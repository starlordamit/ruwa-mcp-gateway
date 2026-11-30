#!/usr/bin/env node
/**
 * End-to-end test for the ruwa-mcp-gateway. No test framework: plain Node
 * asserts with a printed summary and a non-zero exit code on failure.
 *
 * Everything here uses DUMMY values only ("test-token", "test-password").
 * It spins up:
 *   1. a stub ruwa HTTP API (canned /v1/sessions, requires the dummy bearer token),
 *   2. a REAL ruwa-mcp child built from a COPY of the reference clone
 *      (~/workspace/ruwa-review/mcp — never modified), and
 *   3. the gateway itself (built dist/) pointed at both.
 * Then it drives the full OAuth 2.1 flow and MCP calls over HTTP, including
 * negative cases (bad PKCE, reused code, wrong redirect_uri, no token).
 *
 * Usage: npm test   (builds the gateway first)
 * Env override: RUWA_MCP_SOURCE=<path to ruwa mcp/ dir>
 */
import { spawn, execSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const GATEWAY_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const GATEWAY_DIST = path.join(GATEWAY_ROOT, "dist", "index.js");
const RUWA_MCP_SOURCE =
  process.env.RUWA_MCP_SOURCE ?? path.join(process.env.HOME ?? "", "workspace", "ruwa-review", "mcp");

const STUB_PORT = 18771;
const GW_PORT = 18772;
const STUB_URL = `http://127.0.0.1:${STUB_PORT}`;
const GW_URL = `http://127.0.0.1:${GW_PORT}`;
const DUMMY_RUWA_TOKEN = "test-token";
const DUMMY_PASSWORD = "test-password";
const REDIRECT_URI = "https://client.example/cb";

// ---------------------------------------------------------------- checks ---
let passed = 0;
const failures = [];
function check(name, cond, extra = "") {
  if (cond) {
    passed++;
    console.log(`  ok   ${name}`);
  } else {
    failures.push(name);
    console.log(`  FAIL ${name} ${extra}`);
  }
}
function section(title) {
  console.log(`\n== ${title} ==`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier, "utf8").digest("base64url");
  return { verifier, challenge };
}
async function fetchJson(url, opts = {}) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* not JSON */
  }
  return { res, text, json };
}

// ------------------------------------------------------------- stub API ---
// Minimal ruwa stand-in: only what list_sessions needs, plus an auth check
// proving the gateway forwards ITS server-side token (not the client's),
// plus the multipart media endpoint the gateway-native send tool posts to.
const stubState = { seenAuth: null, hits: 0, multipart: null };
const stub = createServer((req, res) => {
  const u = new URL(req.url ?? "/", STUB_URL);
  stubState.hits++;
  if (u.pathname === "/health") {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ status: "ok", version: "0.5.0" }));
    return;
  }
  if (u.pathname === "/v1/sessions" && req.method === "GET") {
    stubState.seenAuth = req.headers.authorization ?? null;
    if (req.headers.authorization !== `Bearer ${DUMMY_RUWA_TOKEN}`) {
      res.writeHead(401, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify([
        { id: "test-session-1", label: "Test Session", status: "connected" },
        { id: "test-session-2", label: "Second Session", status: "disconnected" },
      ]),
    );
    return;
  }
  if (/^\/v1\/sessions\/[^/]+\/messages\/media\/multipart$/.test(u.pathname) && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      stubState.multipart = {
        auth: req.headers.authorization ?? null,
        ctype: req.headers["content-type"] ?? null,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      res.writeHead(202, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "msg-stub-1", timestamp: 1700000000, status: "queued" }));
    });
    return;
  }
  res.writeHead(404, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "not_found" }));
});

let tmpDir = null;
let gatewayProc = null;
let gatewayStderr = "";

async function main() {
  // ------------------------------------------------------- build ruwa-mcp --
  section("Build a real ruwa-mcp from a COPY of the reference clone");
  tmpDir = mkdtempSync(path.join(tmpdir(), "ruwa-gw-e2e-"));
  const copyDir = path.join(tmpDir, "ruwa-mcp");
  cpSync(RUWA_MCP_SOURCE, copyDir, { recursive: true });
  try {
    execSync("npm ci --no-audit --no-fund", { cwd: copyDir, stdio: "pipe", timeout: 120000 });
    execSync("npm run build", { cwd: copyDir, stdio: "pipe", timeout: 120000 });
  } catch (e) {
    console.log("  FAIL building ruwa-mcp copy");
    console.log(String(e.stdout ?? e.stderr ?? e.message).slice(-2000));
    throw e;
  }
  const ruwaMcpEntry = path.join(copyDir, "dist", "index.js");
  check("ruwa-mcp copy builds", true);

  // ------------------------------------------------------------ start all --
  section("Start stub API + gateway");
  await new Promise((resolve) => stub.listen(STUB_PORT, "127.0.0.1", resolve));
  gatewayProc = spawn("node", [GATEWAY_DIST], {
    env: {
      ...process.env,
      PORT: String(GW_PORT),
      PUBLIC_BASE_URL: GW_URL,
      RUWA_BASE_URL: STUB_URL,
      RUWA_API_TOKEN: DUMMY_RUWA_TOKEN,
      RUWA_MCP_ENTRY: ruwaMcpEntry,
      GATEWAY_PASSWORD: DUMMY_PASSWORD,
      // Small cap + isolated download dir so the media-tool checks below
      // can prove size/traversal rejection cheaply and hermetically.
      GATEWAY_DOWNLOAD_DIR: path.join(tmpDir, "dl"),
      GATEWAY_MEDIA_MAX_BYTES: "4096",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  gatewayProc.stderr.on("data", (d) => {
    gatewayStderr += d.toString();
  });
  const exited = new Promise((resolve) => gatewayProc.once("exit", (code) => resolve(code)));
  let healthy = false;
  for (let i = 0; i < 60; i++) {
    if (gatewayProc.exitCode !== null) break;
    try {
      const r = await fetch(`${GW_URL}/health`);
      if (r.status === 200) {
        healthy = true;
        break;
      }
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  check("gateway /health returns 200", healthy, gatewayStderr.slice(-500));
  if (!healthy) throw new Error(`gateway did not start. stderr:\n${gatewayStderr.slice(-2000)}`);
  void exited;

  // ------------------------------------------------------------ metadata ---
  section("OAuth discovery metadata");
  {
    const { res, json } = await fetchJson(`${GW_URL}/.well-known/oauth-protected-resource`);
    check("protected-resource metadata: 200", res.status === 200);
    check("protected-resource metadata: resource is the MCP URL", json?.resource === `${GW_URL}/mcp`);
    check(
      "protected-resource metadata: names the authorization server",
      Array.isArray(json?.authorization_servers) && json.authorization_servers.includes(`${GW_URL}/oauth`),
    );
    check("protected-resource metadata: scopes", JSON.stringify(json?.scopes_supported) === JSON.stringify(["whatsapp:read", "whatsapp:send", "whatsapp:manage"]));
  }
  {
    const { res, json } = await fetchJson(`${GW_URL}/.well-known/oauth-authorization-server`);
    check("authorization-server metadata (root): 200", res.status === 200);
    check("AS metadata: issuer + endpoints", json?.issuer === `${GW_URL}/oauth` && json?.authorization_endpoint === `${GW_URL}/oauth/authorize` && json?.token_endpoint === `${GW_URL}/oauth/token` && json?.registration_endpoint === `${GW_URL}/oauth/register`);
    check("AS metadata: S256 PKCE + code grant + public clients", JSON.stringify(json?.code_challenge_methods_supported) === `["S256"]` && json?.grant_types_supported?.includes("authorization_code") && json?.grant_types_supported?.includes("refresh_token") && JSON.stringify(json?.token_endpoint_auth_methods_supported) === `["none"]`);
  }
  {
    const { res, json } = await fetchJson(`${GW_URL}/oauth/.well-known/oauth-authorization-server`);
    check("AS metadata also served under /oauth path", res.status === 200 && json?.issuer === `${GW_URL}/oauth`);
  }

  // ------------------------------------------------------------------ DCR --
  section("Dynamic client registration");
  let clientId;
  {
    const { res, json } = await fetchJson(`${GW_URL}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [REDIRECT_URI], client_name: "e2e-test-client" }),
    });
    check("DCR: 201 + client_id", res.status === 201 && typeof json?.client_id === "string");
    clientId = json?.client_id;
    check("DCR: echoes redirect_uris, public-client auth", JSON.stringify(json?.redirect_uris) === JSON.stringify([REDIRECT_URI]) && json?.token_endpoint_auth_method === "none");
  }
  {
    const { res } = await fetchJson(`${GW_URL}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_name: "no-redirects" }),
    });
    check("DCR without redirect_uris: 400", res.status === 400);
  }
  {
    const { res } = await fetchJson(`${GW_URL}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://evil.example/cb"] }),
    });
    check("DCR with non-https non-loopback redirect_uri: 400", res.status === 400);
  }
  {
    const { res } = await fetchJson(`${GW_URL}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://localhost:9999/cb"] }),
    });
    check("DCR with http loopback redirect_uri: allowed", res.status === 201);
  }

  // -------------------------------------------------------------- authorize --
  section("Authorization endpoint");
  const { verifier, challenge } = pkce();
  const authParams = {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: "whatsapp:read whatsapp:send whatsapp:manage",
    state: "state-123",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${GW_URL}/mcp`,
  };
  const authQuery = new URLSearchParams(authParams).toString();
  {
    const res = await fetch(`${GW_URL}/oauth/authorize?${authQuery}`);
    const body = await res.text();
    check("authorize GET: 200 login page", res.status === 200 && /password/i.test(body) && body.includes("whatsapp:send"));
  }
  {
    const bad = new URLSearchParams({ ...authParams, redirect_uri: "https://evil.example/cb" }).toString();
    const res = await fetch(`${GW_URL}/oauth/authorize?${bad}`, { redirect: "manual" });
    check("authorize GET with unregistered redirect_uri: 400, no redirect", res.status === 400 && !res.headers.get("location"));
  }
  {
    const bad = new URLSearchParams({ ...authParams, client_id: "client_nope" }).toString();
    const res = await fetch(`${GW_URL}/oauth/authorize?${bad}`, { redirect: "manual" });
    check("authorize GET with unknown client: 400", res.status === 400);
  }
  {
    const noPkce = new URLSearchParams({ ...authParams });
    noPkce.delete("code_challenge");
    noPkce.delete("code_challenge_method");
    const res = await fetch(`${GW_URL}/oauth/authorize?${noPkce.toString()}`, { redirect: "manual" });
    const loc = res.headers.get("location") ?? "";
    check("authorize GET without PKCE: redirects with error, no code", res.status === 302 && loc.includes("error=invalid_request") && !loc.includes("code="));
  }

  async function authorizeRound(password, challengeValue) {
    const form = new URLSearchParams({ ...authParams, code_challenge: challengeValue, password, decision: "approve" });
    const res = await fetch(`${GW_URL}/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
      redirect: "manual",
    });
    return { res, location: res.headers.get("location"), body: await res.text() };
  }
  {
    const { res, location, body } = await authorizeRound("wrong-password", challenge);
    check("authorize POST wrong password: re-renders, no redirect", res.status === 200 && !location && body.includes("Wrong password"));
  }
  let code;
  {
    const { res, location } = await authorizeRound(DUMMY_PASSWORD, challenge);
    check("authorize POST correct password: 302 to registered redirect_uri", res.status === 302 && !!location && location.startsWith(REDIRECT_URI));
    const u = new URL(location ?? "");
    code = u.searchParams.get("code");
    check("authorize redirect: code + exact state echo", !!code && u.searchParams.get("state") === "state-123");
  }

  async function exchangeCode(codeValue, verifierValue) {
    return fetchJson(`${GW_URL}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code: codeValue,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifierValue,
      }),
    });
  }

  // ---------------------------------------------------------------- token --
  section("Token endpoint");
  let accessToken;
  let refreshToken;
  {
    const { res, json } = await exchangeCode(code, verifier);
    check("code exchange: 200 + tokens", res.status === 200 && typeof json?.access_token === "string" && typeof json?.refresh_token === "string");
    check("code exchange: Bearer, 1h expiry, scopes", json?.token_type === "Bearer" && json?.expires_in === 3600 && json?.scope === "whatsapp:read whatsapp:send whatsapp:manage");
    accessToken = json?.access_token;
    refreshToken = json?.refresh_token;
  }
  {
    const { res, json } = await exchangeCode(code, verifier);
    check("reused authorization code: invalid_grant", res.status === 400 && json?.error === "invalid_grant");
  }
  {
    // Fresh code, then exchange with the WRONG verifier.
    const second = pkce();
    const { location } = await authorizeRound(DUMMY_PASSWORD, second.challenge);
    const code2 = new URL(location ?? "").searchParams.get("code");
    const { res, json } = await exchangeCode(code2, "totally-wrong-verifier");
    check("wrong PKCE verifier: invalid_grant", res.status === 400 && json?.error === "invalid_grant");
  }

  // ------------------------------------------------------- MCP over HTTP ---
  section("MCP endpoint (raw fetch)");
  {
    const { res } = await fetchJson(`${GW_URL}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "e2e", version: "0" } } }),
    });
    check("POST /mcp without token: 401", res.status === 401);
    check("401 carries RFC 9728 WWW-Authenticate challenge", (res.headers.get("www-authenticate") ?? "").includes("/.well-known/oauth-protected-resource"));
  }
  {
    const { res } = await fetchJson(`${GW_URL}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer nope-not-a-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    check("POST /mcp with bogus token: 401", res.status === 401);
  }
  {
    const res = await fetch(`${GW_URL}/mcp`, { method: "GET", headers: { Authorization: `Bearer ${accessToken}` } });
    check("GET /mcp: 405 (no server-initiated stream)", res.status === 405);
  }
  async function mcpCall(payload, token = accessToken) {
    const { res, json } = await fetchJson(`${GW_URL}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "Mcp-Protocol-Version": "2024-11-05",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
    return { res, json };
  }
  {
    const { res, json } = await mcpCall({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "e2e", version: "0" } } });
    check("initialize: 200 + serverInfo ruwa", res.status === 200 && json?.result?.serverInfo?.name === "ruwa");
  }
  {
    const res = await fetch(`${GW_URL}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
    });
    check("notifications/initialized: 202", res.status === 202);
  }
  {
    const { res, json } = await mcpCall({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
    const names = (json?.result?.tools ?? []).map((t) => t.name);
    check("tools/list: 200 + 50 tools (48 proxied + 2 gateway-native)", res.status === 200 && names.length === 50, `got ${names.length}`);
    check("tools/list: includes list_sessions + send_text", names.includes("list_sessions") && names.includes("send_text"));
    check(
      "tools/list: gateway media tools merged, no duplicate names",
      names.includes("gateway_send_media") &&
        names.includes("gateway_download_file") &&
        new Set(names).size === names.length,
    );
  }
  {
    const { res, json } = await mcpCall({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "list_sessions", arguments: {} } });
    const text = json?.result?.content?.[0]?.text ?? "";
    check("tools/call list_sessions: stub data proxied back", res.status === 200 && text.includes("test-session-1") && text.includes("Test Session"));
    check("stub API saw the gateway's server-side token (not the OAuth token)", stubState.seenAuth === `Bearer ${DUMMY_RUWA_TOKEN}`, `saw: ${stubState.seenAuth}`);
  }
  {
    // Two concurrent calls with the SAME JSON-RPC id must not cross responses.
    const [a, b] = await Promise.all([
      mcpCall({ jsonrpc: "2.0", id: 7, method: "tools/list", params: {} }),
      mcpCall({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "list_sessions", arguments: {} } }),
    ]);
    const aIsList = Array.isArray(a.json?.result?.tools);
    const bText = b.json?.result?.content?.[0]?.text ?? "";
    check("concurrent calls with duplicate ids: responses not mixed up", aIsList && bText.includes("test-session-1"));
  }

  // ------------------------------------------- gateway-native media tools ---
  section("Gateway-native media tools (over HTTP, stub ruwa API)");
  const dlDir = path.join(tmpDir, "dl");
  {
    const { res } = await fetchJson(`${GW_URL}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 20,
        method: "tools/call",
        params: {
          name: "gateway_send_media",
          arguments: { session_id: "s", to: "1", type: "image", content_base64: "aGk=", mime: "image/png" },
        },
      }),
    });
    check("gateway tool without token: 401 (same bearer gate as /mcp)", res.status === 401);
  }
  {
    const { res, json } = await mcpCall({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "gateway_send_media",
        arguments: {
          session_id: "test-session-1",
          to: "1234567890",
          type: "image",
          content_base64: Buffer.from("stub-png-bytes").toString("base64"),
          mime: "image/png",
          filename: "pic.png",
          caption: "hi",
        },
      },
    });
    const text = json?.result?.content?.[0]?.text ?? "";
    check("gateway_send_media: 200 + ruwa queued response", res.status === 200 && text.includes("queued") && text.includes("msg-stub-1"), text.slice(0, 200));
    check(
      "gateway_send_media: stub saw server-side bearer token + multipart body",
      stubState.multipart?.auth === `Bearer ${DUMMY_RUWA_TOKEN}` &&
        (stubState.multipart?.ctype ?? "").includes("multipart/form-data") &&
        (stubState.multipart?.body ?? "").includes("stub-png-bytes") &&
        (stubState.multipart?.body ?? "").includes('"to":"1234567890"') &&
        (stubState.multipart?.body ?? "").includes("pic.png"),
      `auth=${stubState.multipart?.auth} ctype=${stubState.multipart?.ctype}`,
    );
  }
  async function gatewayCall(id, name, args) {
    const { json } = await mcpCall({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } });
    return json?.result;
  }
  {
    const result = await gatewayCall(22, "gateway_send_media", {
      session_id: "test-session-1",
      to: "1",
      type: "image",
      content_base64: Buffer.alloc(5000, 0x61).toString("base64"),
      mime: "image/png",
    });
    check("gateway_send_media oversize: isError, names the limit", result?.isError === true && (result?.content?.[0]?.text ?? "").includes("limit"));
  }
  {
    const result = await gatewayCall(23, "gateway_send_media", {
      session_id: "test-session-1",
      to: "1",
      type: "image",
      content_base64: "!!!not-base64!!!",
      mime: "image/png",
    });
    check("gateway_send_media bad base64: isError", result?.isError === true);
  }
  {
    const result = await gatewayCall(24, "gateway_send_media", {
      session_id: "test-session-1",
      to: "1",
      type: "teleport",
      content_base64: "aGk=",
      mime: "image/png",
    });
    check("gateway_send_media bad type: isError", result?.isError === true);
  }
  {
    const fixture = path.join(dlDir, "ruwa-e2e1.bin");
    writeFileSync(fixture, Buffer.from("e2e-download-bytes"));
    const result = await gatewayCall(25, "gateway_download_file", { path: fixture });
    const data = JSON.parse(result?.content?.[0]?.text ?? "{}");
    check(
      "gateway_download_file: base64 round-trip + metadata",
      result?.isError !== true &&
        Buffer.from(data.content_base64 ?? "", "base64").toString("utf8") === "e2e-download-bytes" &&
        data.filename === "ruwa-e2e1.bin" &&
        data.bytes === 18,
      result?.content?.[0]?.text?.slice(0, 120),
    );
    check("gateway_download_file: temp file removed after read", !existsSync(fixture));
  }
  {
    const trav = await gatewayCall(26, "gateway_download_file", { path: "../../etc/passwd" });
    check("gateway_download_file traversal: isError", trav?.isError === true);
    const enc = await gatewayCall(27, "gateway_download_file", { path: "%2e%2e%2fetc%2fpasswd" });
    check("gateway_download_file encoded traversal: isError", enc?.isError === true);
  }
  {
    const outside = path.join(tmpDir, "ruwa-outside1.bin");
    writeFileSync(outside, "x");
    const result = await gatewayCall(28, "gateway_download_file", { path: outside });
    check("gateway_download_file outside root: isError", result?.isError === true);
    const wrongPattern = path.join(dlDir, "notes.txt");
    writeFileSync(wrongPattern, "x");
    const result2 = await gatewayCall(29, "gateway_download_file", { path: wrongPattern });
    check("gateway_download_file wrong filename pattern: isError", result2?.isError === true);
  }
  {
    const target = path.join(tmpDir, "secret.bin");
    writeFileSync(target, "secret");
    const link = path.join(dlDir, "ruwa-link1.bin");
    symlinkSync(target, link);
    const result = await gatewayCall(30, "gateway_download_file", { path: link });
    check("gateway_download_file symlink escape: isError", result?.isError === true);
  }
  {
    const big = path.join(dlDir, "ruwa-big1.bin");
    writeFileSync(big, Buffer.alloc(5000, 0x61));
    const result = await gatewayCall(31, "gateway_download_file", { path: big });
    check(
      "gateway_download_file oversize: isError, file left in place",
      result?.isError === true && existsSync(big),
    );
  }

  // ------------------------------------------------- MCP via the real SDK ---
  section("MCP via the SDK Streamable HTTP client (connector-style)");
  try {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
    const transport = new StreamableHTTPClientTransport(new URL(`${GW_URL}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${accessToken}` } },
    });
    const client = new Client({ name: "e2e-sdk", version: "0.0.0" }, { capabilities: {} });
    await client.connect(transport);
    const tools = await client.listTools();
    check("SDK client: listTools returns 50 tools", tools.tools.length === 50, `got ${tools.tools.length}`);
    const called = await client.callTool({ name: "list_sessions", arguments: {} });
    const text = called.content?.[0]?.text ?? "";
    check("SDK client: callTool list_sessions returns stub data", text.includes("test-session-1"));
    await client.close();
  } catch (e) {
    check("SDK client flow completes", false, String(e?.message ?? e));
  }

  // ------------------------------------------------- refresh + revocation --
  section("Refresh-token rotation, reuse detection, revocation");
  let tokenB;
  {
    const { res, json } = await fetchJson(`${GW_URL}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }),
    });
    check("refresh grant: 200 + new token pair", res.status === 200 && typeof json?.access_token === "string" && typeof json?.refresh_token === "string" && json.access_token !== accessToken);
    tokenB = json?.access_token;
    const rotatedRefresh = json?.refresh_token;
    const reuse = await fetchJson(`${GW_URL}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId }),
    });
    check("reused refresh token: invalid_grant", reuse.res.status === 400 && reuse.json?.error === "invalid_grant");
    // Reuse revokes the whole family, so the just-rotated token must now fail.
    const { res: probe } = await mcpCall({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }, tokenB);
    check("refresh reuse revokes the token family", probe.status === 401);
  }
  {
    // Fresh authorization for the revocation check.
    const third = pkce();
    const { location } = await authorizeRound(DUMMY_PASSWORD, third.challenge);
    const code3 = new URL(location ?? "").searchParams.get("code");
    const { json } = await exchangeCode(code3, third.verifier);
    const tokenC = json?.access_token;
    const { res: before } = await mcpCall({ jsonrpc: "2.0", id: 10, method: "tools/list", params: {} }, tokenC);
    check("fresh token works before revocation", before.status === 200);
    const { res: rev } = await fetchJson(`${GW_URL}/oauth/revoke`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokenC, token_type_hint: "access_token" }),
    });
    check("revoke: 200", rev.status === 200);
    const { res: after } = await mcpCall({ jsonrpc: "2.0", id: 11, method: "tools/list", params: {} }, tokenC);
    check("revoked token rejected on /mcp", after.status === 401);
  }
  {
    const { res, json } = await fetchJson(`${GW_URL}/health`);
    check("GET /health: unauthenticated {status:ok}", res.status === 200 && json?.status === "ok");
  }

  console.log(`\nE2E RESULT: ${passed} passed, ${failures.length} failed${failures.length ? ` — ${failures.join("; ")}` : ""}`);
  return failures.length === 0;
}

let ok = false;
try {
  ok = await main();
} catch (e) {
  console.log(`\nE2E ABORTED: ${e?.message ?? e}`);
  if (gatewayStderr) console.log(`gateway stderr (tail):\n${gatewayStderr.slice(-2000)}`);
} finally {
  try {
    if (gatewayProc && gatewayProc.exitCode === null) {
      gatewayProc.kill("SIGTERM");
      await sleep(500);
      if (gatewayProc.exitCode === null) gatewayProc.kill("SIGKILL");
    }
  } catch {
    /* ignore */
  }
  try {
    stub.close();
  } catch {
    /* ignore */
  }
  if (tmpDir) {
    try {
      rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}
process.exit(ok ? 0 : 1);
