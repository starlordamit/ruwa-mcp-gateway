import type { IncomingMessage, ServerResponse } from "node:http";
import type { GatewayConfig } from "./config.js";
import {
  RateLimiter,
  escapeHtml,
  randomToken,
  readBodyText,
  sendHtml,
  sendJson,
  sha256Base64url,
  timingSafeEqualStr,
  verifyPassword,
} from "./util.js";
import { errorPage, loginPage } from "./loginPage.js";

/**
 * OAuth 2.1 authorization server for the gateway (single user, in-memory).
 *
 * The gateway is both the MCP resource server and the authorization server:
 * ChatGPT/Claude discover it via the protected-resource metadata, register
 * dynamically (DCR), and the owner approves access on a password-gated page.
 * Issued tokens are opaque random strings stored only in memory, so a gateway
 * restart logs every client out (re-authorization is one password approval).
 *
 * Security notes are inline at each critical check.
 */

export const SCOPES = ["whatsapp:read", "whatsapp:send", "whatsapp:manage"];

const CODE_TTL_MS = 10 * 60 * 1000; // authorization codes: 10 minutes, single-use
const ACCESS_TTL_MS = 60 * 60 * 1000; // access tokens: 1 hour
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000; // refresh tokens: 30 days
const MAX_FORM_BYTES = 64 * 1024;

export interface ClientRegistration {
  clientId: string;
  redirectUris: string[];
  clientName?: string;
  issuedAt: number;
}

interface AuthCodeRecord {
  clientId: string;
  redirectUri: string;
  challenge: string;
  resource: string | null;
  scope: string[];
  expiresAt: number;
}

interface AccessTokenRecord {
  clientId: string;
  scope: string[];
  resource: string;
  familyId: string;
  expiresAt: number;
}

interface RefreshTokenRecord {
  clientId: string;
  scope: string[];
  resource: string;
  familyId: string;
  expiresAt: number;
}

export class OAuthStore {
  readonly clients = new Map<string, ClientRegistration>();
  private readonly codes = new Map<string, AuthCodeRecord>();
  private readonly accessTokens = new Map<string, AccessTokenRecord>();
  private readonly refreshTokens = new Map<string, RefreshTokenRecord>();
  /** Refresh tokens already rotated: presenting one again means token theft. */
  private readonly usedRefreshTokens = new Map<string, string>(); // token -> familyId

  getClient(clientId: string): ClientRegistration | undefined {
    return this.clients.get(clientId);
  }

  registerClient(redirectUris: string[], clientName?: string): ClientRegistration {
    const clientId = `client_${randomToken(16)}`;
    const reg: ClientRegistration = { clientId, redirectUris, clientName, issuedAt: Date.now() };
    this.clients.set(clientId, reg);
    return reg;
  }

  createCode(rec: AuthCodeRecord): string {
    const code = randomToken();
    this.codes.set(code, { ...rec, expiresAt: Date.now() + CODE_TTL_MS });
    return code;
  }

  /**
   * Consume an authorization code. The code is deleted on first lookup, before
   * any other check runs, so it is single-use even if PKCE verification fails
   * (this stops an attacker brute-forcing verifiers against a stolen code).
   */
  consumeCode(code: string): AuthCodeRecord | null {
    const rec = this.codes.get(code);
    if (!rec) return null;
    this.codes.delete(code);
    if (rec.expiresAt <= Date.now()) return null;
    return rec;
  }

  issueTokens(
    clientId: string,
    scope: string[],
    resource: string,
    familyId: string = randomToken(16),
  ): { accessToken: string; refreshToken: string; expiresIn: number } {
    const now = Date.now();
    const accessToken = randomToken();
    const refreshToken = randomToken();
    this.accessTokens.set(accessToken, {
      clientId,
      scope,
      resource,
      familyId,
      expiresAt: now + ACCESS_TTL_MS,
    });
    this.refreshTokens.set(refreshToken, {
      clientId,
      scope,
      resource,
      familyId,
      expiresAt: now + REFRESH_TTL_MS,
    });
    return { accessToken, refreshToken, expiresIn: ACCESS_TTL_MS / 1000 };
  }

  verifyAccessToken(token: string): AccessTokenRecord | null {
    const rec = this.accessTokens.get(token);
    if (!rec) return null;
    if (rec.expiresAt <= Date.now()) {
      this.accessTokens.delete(token);
      return null;
    }
    return rec;
  }

  /**
   * Rotate a refresh token. Returns new tokens, or an error. Presenting an
   * already-rotated token is treated as theft: the whole token family is
   * revoked immediately (RFC 6819 §5.2.2.3 / OAuth 2.1 best practice).
   */
  rotateRefreshToken(
    token: string,
    expectedClientId?: string,
  ): { ok: true; issued: ReturnType<OAuthStore["issueTokens"]>; scope: string[] } | { ok: false; error: string } {
    const reusedFamily = this.usedRefreshTokens.get(token);
    if (reusedFamily) {
      this.revokeFamily(reusedFamily);
      return { ok: false, error: "invalid_grant" };
    }
    const rec = this.refreshTokens.get(token);
    if (!rec) return { ok: false, error: "invalid_grant" };
    if (rec.expiresAt <= Date.now()) {
      this.refreshTokens.delete(token);
      return { ok: false, error: "invalid_grant" };
    }
    if (expectedClientId !== undefined && rec.clientId !== expectedClientId) {
      return { ok: false, error: "invalid_grant" };
    }
    // Rotate: old token dies, is remembered as used, new pair keeps the family.
    this.refreshTokens.delete(token);
    this.usedRefreshTokens.set(token, rec.familyId);
    const issued = this.issueTokens(rec.clientId, rec.scope, rec.resource, rec.familyId);
    return { ok: true, issued, scope: rec.scope };
  }

  revokeToken(token: string): void {
    if (this.accessTokens.delete(token)) return;
    const rec = this.refreshTokens.get(token);
    if (rec) {
      this.refreshTokens.delete(token);
      this.usedRefreshTokens.set(token, rec.familyId);
    }
  }

  private revokeFamily(familyId: string): void {
    for (const [token, rec] of this.refreshTokens) {
      if (rec.familyId === familyId) {
        this.refreshTokens.delete(token);
        this.usedRefreshTokens.set(token, familyId);
      }
    }
    for (const [token, rec] of this.accessTokens) {
      if (rec.familyId === familyId) this.accessTokens.delete(token);
    }
  }
}

/** RFC 9728 protected-resource metadata. */
export function protectedResourceMetadata(cfg: GatewayConfig): Record<string, unknown> {
  return {
    resource: cfg.mcpUrl,
    authorization_servers: [cfg.issuer],
    scopes_supported: SCOPES,
    bearer_methods_supported: ["header"],
  };
}

/** RFC 8414 authorization-server metadata. */
export function authorizationServerMetadata(cfg: GatewayConfig): Record<string, unknown> {
  return {
    issuer: cfg.issuer,
    authorization_endpoint: `${cfg.issuer}/authorize`,
    token_endpoint: `${cfg.issuer}/token`,
    registration_endpoint: `${cfg.issuer}/register`,
    revocation_endpoint: `${cfg.issuer}/revoke`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    scopes_supported: SCOPES,
  };
}

export interface AuthorizeParams {
  clientId: string;
  redirectUri: string;
  scope: string[];
  state: string | null;
  challenge: string;
  resource: string | null;
}

export type AuthorizeValidation =
  | { ok: true; params: AuthorizeParams }
  | { ok: false; fatal: boolean; error: string; description: string };

/**
 * Validate an authorization request. `fatal` failures (unknown client or a
 * redirect_uri that does not EXACTLY match a registered one) must never
 * redirect the browser — the redirect target itself is untrusted there.
 * All other failures redirect back with an OAuth error code, per spec.
 */
export function validateAuthorizeParams(
  query: URLSearchParams,
  store: OAuthStore,
  canonicalMcpUrl: string,
): AuthorizeValidation {
  const clientId = query.get("client_id") ?? "";
  const client = clientId ? store.getClient(clientId) : undefined;
  const redirectUri = query.get("redirect_uri") ?? "";
  if (!client) {
    return { ok: false, fatal: true, error: "invalid_client", description: "Unknown client_id." };
  }
  // SECURITY: exact string match against the registered list. No prefix,
  // suffix, or normalization tricks — an open redirector here would leak
  // authorization codes to an attacker.
  if (!redirectUri || !client.redirectUris.includes(redirectUri)) {
    return {
      ok: false,
      fatal: true,
      error: "invalid_request",
      description: "redirect_uri does not exactly match a redirect URI registered for this client.",
    };
  }
  if (query.get("response_type") !== "code") {
    return {
      ok: false,
      fatal: false,
      error: "unsupported_response_type",
      description: "Only response_type=code is supported.",
    };
  }
  const challenge = query.get("code_challenge");
  const method = query.get("code_challenge_method");
  // SECURITY: PKCE with S256 is mandatory (OAuth 2.1). Without it, anyone who
  // intercepts the code in the redirect could redeem it.
  if (!challenge || method !== "S256") {
    return {
      ok: false,
      fatal: false,
      error: "invalid_request",
      description: "code_challenge with code_challenge_method=S256 is required.",
    };
  }
  const resource = query.get("resource");
  if (resource !== null && resource !== canonicalMcpUrl) {
    return {
      ok: false,
      fatal: false,
      error: "invalid_target",
      description: "resource must be the gateway MCP URL.",
    };
  }
  const rawScope = query.get("scope");
  let scope = [...SCOPES];
  if (rawScope !== null && rawScope.trim() !== "") {
    scope = rawScope.split(/\s+/).filter(Boolean);
    if (scope.some((s) => !SCOPES.includes(s))) {
      return { ok: false, fatal: false, error: "invalid_scope", description: "Requested scope is not supported." };
    }
  }
  return {
    ok: true,
    params: {
      clientId,
      redirectUri,
      scope,
      state: query.get("state"),
      challenge,
      resource,
    },
  };
}

/** Build a redirect URL, preserving any query params already on the target. */
export function buildRedirect(redirectUri: string, params: Record<string, string>): string {
  const u = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  return u.toString();
}

export interface OAuthContext {
  cfg: GatewayConfig;
  store: OAuthStore;
  loginLimiter: RateLimiter;
  clientIp: string;
}

const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

function oauthError(res: ServerResponse, status: number, error: string, description: string): void {
  sendJson(res, status, { error, error_description: description }, NO_STORE);
}

function isLoopbackOrHttps(raw: string): boolean {
  try {
    const u = new URL(raw);
    if (u.protocol === "https:") return true;
    // Loopback http redirect URIs are allowed for native/desktop clients (RFC 8252).
    if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]")) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** POST /oauth/register — Dynamic Client Registration (RFC 7591). */
export async function handleRegister(req: IncomingMessage, res: ServerResponse, ctx: OAuthContext): Promise<void> {
  let body: unknown;
  try {
    body = JSON.parse(await readBodyText(req, MAX_FORM_BYTES));
  } catch {
    oauthError(res, 400, "invalid_client_metadata", "Request body must be valid JSON.");
    return;
  }
  const obj = body as Record<string, unknown>;
  const redirectUris = obj.redirect_uris;
  if (
    !Array.isArray(redirectUris) ||
    redirectUris.length === 0 ||
    redirectUris.some((u) => typeof u !== "string" || !isLoopbackOrHttps(u))
  ) {
    oauthError(
      res,
      400,
      "invalid_redirect_uri",
      "redirect_uris must be a non-empty array of https URLs (http loopback allowed).",
    );
    return;
  }
  const clientName = typeof obj.client_name === "string" ? obj.client_name : undefined;
  const reg = ctx.store.registerClient(redirectUris as string[], clientName);
  sendJson(
    res,
    201,
    {
      client_id: reg.clientId,
      client_id_issued_at: Math.floor(reg.issuedAt / 1000),
      redirect_uris: reg.redirectUris,
      ...(clientName ? { client_name: clientName } : {}),
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    NO_STORE,
  );
}

/** GET /oauth/authorize — render the password + consent page. */
export async function handleAuthorizeGet(
  _req: IncomingMessage,
  res: ServerResponse,
  ctx: OAuthContext,
  query: URLSearchParams,
): Promise<void> {
  const v = validateAuthorizeParams(query, ctx.store, ctx.cfg.mcpUrl);
  if (!v.ok) {
    if (v.fatal) {
      sendHtml(res, 400, errorPage("Authorization request invalid", escapeHtml(v.description)));
      return;
    }
    const redirectUri = query.get("redirect_uri") ?? "";
    const params: Record<string, string> = { error: v.error, error_description: v.description };
    const state = query.get("state");
    if (state !== null) params.state = state;
    res.writeHead(302, { Location: buildRedirect(redirectUri, params), ...NO_STORE });
    res.end();
    return;
  }
  const client = ctx.store.getClient(v.params.clientId);
  sendHtml(
    res,
    200,
    loginPage({
      clientName: client?.clientName,
      scope: v.params.scope,
      redirectUri: v.params.redirectUri,
      fields: {
        client_id: v.params.clientId,
        redirect_uri: v.params.redirectUri,
        response_type: "code",
        scope: v.params.scope.join(" "),
        ...(v.params.state !== null ? { state: v.params.state } : {}),
        code_challenge: v.params.challenge,
        code_challenge_method: "S256",
        ...(v.params.resource !== null ? { resource: v.params.resource } : {}),
      },
    }),
  );
}

/** POST /oauth/authorize — password check + consent decision. */
export async function handleAuthorizePost(req: IncomingMessage, res: ServerResponse, ctx: OAuthContext): Promise<void> {
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await readBodyText(req, MAX_FORM_BYTES));
  } catch {
    sendHtml(res, 400, errorPage("Bad request", "Could not read the form body."));
    return;
  }
  // Re-validate everything from the submitted fields: hidden form fields are
  // attacker-controlled input, never trusted on their own.
  const v = validateAuthorizeParams(form, ctx.store, ctx.cfg.mcpUrl);
  if (!v.ok) {
    if (v.fatal) {
      sendHtml(res, 400, errorPage("Authorization request invalid", escapeHtml(v.description)));
      return;
    }
    const redirectUri = form.get("redirect_uri") ?? "";
    const params: Record<string, string> = { error: v.error, error_description: v.description };
    const state = form.get("state");
    if (state !== null) params.state = state;
    res.writeHead(302, { Location: buildRedirect(redirectUri, params), ...NO_STORE });
    res.end();
    return;
  }
  const { redirectUri, state } = v.params;
  const deny = (): void => {
    const params: Record<string, string> = { error: "access_denied", error_description: "The owner denied the request." };
    if (state !== null) params.state = state;
    res.writeHead(302, { Location: buildRedirect(redirectUri, params), ...NO_STORE });
    res.end();
  };
  if (form.get("decision") === "deny") {
    deny();
    return;
  }
  // Brute-force throttle on failed passwords, per client IP.
  if (ctx.loginLimiter.isLimited(ctx.clientIp)) {
    sendHtml(res, 429, errorPage("Too many attempts", "Too many failed password attempts. Wait a minute and try again."));
    return;
  }
  const password = form.get("password") ?? "";
  if (!verifyPassword(password, ctx.cfg.gatewayPasswordHash)) {
    ctx.loginLimiter.recordFailure(ctx.clientIp);
    const client = ctx.store.getClient(v.params.clientId);
    sendHtml(
      res,
      200,
      loginPage({
        clientName: client?.clientName,
        scope: v.params.scope,
        redirectUri,
        error: "Wrong password.",
        fields: {
          client_id: v.params.clientId,
          redirect_uri: redirectUri,
          response_type: "code",
          scope: v.params.scope.join(" "),
          ...(state !== null ? { state } : {}),
          code_challenge: v.params.challenge,
          code_challenge_method: "S256",
          ...(v.params.resource !== null ? { resource: v.params.resource } : {}),
        },
      }),
    );
    return;
  }
  ctx.loginLimiter.reset(ctx.clientIp);
  const code = ctx.store.createCode({
    clientId: v.params.clientId,
    redirectUri,
    challenge: v.params.challenge,
    resource: v.params.resource,
    scope: v.params.scope,
    expiresAt: 0, // set by createCode
  });
  const params: Record<string, string> = { code };
  if (state !== null) params.state = state;
  res.writeHead(302, { Location: buildRedirect(redirectUri, params), ...NO_STORE });
  res.end();
}

/** POST /oauth/token — authorization_code + refresh_token grants. */
export async function handleToken(req: IncomingMessage, res: ServerResponse, ctx: OAuthContext): Promise<void> {
  let form: URLSearchParams;
  try {
    form = new URLSearchParams(await readBodyText(req, MAX_FORM_BYTES));
  } catch {
    oauthError(res, 400, "invalid_request", "Could not read the form body.");
    return;
  }
  const grantType = form.get("grant_type");
  if (grantType === "authorization_code") {
    const code = form.get("code") ?? "";
    const redirectUri = form.get("redirect_uri") ?? "";
    const clientId = form.get("client_id") ?? "";
    const verifier = form.get("code_verifier") ?? "";
    const rec = ctx.store.consumeCode(code);
    if (!rec || rec.clientId !== clientId || rec.redirectUri !== redirectUri) {
      oauthError(res, 400, "invalid_grant", "The authorization code is invalid, expired, or already used.");
      return;
    }
    // SECURITY: PKCE check — the verifier must hash to the challenge from the
    // authorize step, compared in constant time. A wrong verifier burns the
    // (already consumed) code.
    if (!verifier || !timingSafeEqualStr(sha256Base64url(verifier), rec.challenge)) {
      oauthError(res, 400, "invalid_grant", "PKCE code_verifier does not match the code_challenge.");
      return;
    }
    const issued = ctx.store.issueTokens(rec.clientId, rec.scope, rec.resource ?? ctx.cfg.mcpUrl);
    sendJson(res, 200, {
      access_token: issued.accessToken,
      token_type: "Bearer",
      expires_in: issued.expiresIn,
      refresh_token: issued.refreshToken,
      scope: rec.scope.join(" "),
    }, NO_STORE);
    return;
  }
  if (grantType === "refresh_token") {
    const refreshToken = form.get("refresh_token") ?? "";
    const clientId = form.get("client_id") ?? undefined;
    const rotated = ctx.store.rotateRefreshToken(refreshToken, clientId);
    if (!rotated.ok) {
      oauthError(res, 400, "invalid_grant", "The refresh token is invalid, expired, or already used.");
      return;
    }
    sendJson(res, 200, {
      access_token: rotated.issued.accessToken,
      token_type: "Bearer",
      expires_in: rotated.issued.expiresIn,
      refresh_token: rotated.issued.refreshToken,
      scope: rotated.scope.join(" "),
    }, NO_STORE);
    return;
  }
  oauthError(res, 400, "unsupported_grant_type", "Only authorization_code and refresh_token grants are supported.");
}

/** POST /oauth/revoke — RFC 7009. Always 200, even for unknown tokens. */
export async function handleRevoke(req: IncomingMessage, res: ServerResponse, ctx: OAuthContext): Promise<void> {
  try {
    const form = new URLSearchParams(await readBodyText(req, MAX_FORM_BYTES));
    const token = form.get("token");
    if (token) ctx.store.revokeToken(token);
  } catch {
    // A malformed body still gets a 200: revocation must not leak whether a
    // token existed, and clients retry on errors.
  }
  sendJson(res, 200, {}, NO_STORE);
}
