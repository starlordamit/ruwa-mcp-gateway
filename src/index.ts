#!/usr/bin/env node
/**
 * ruwa-mcp-gateway — remote MCP access to ruwa (self-hosted WhatsApp).
 *
 * Exposes the stdio-only ruwa-mcp server over HTTPS as a remote MCP server
 * (Streamable HTTP) with an OAuth 2.1 authorization server in front, so
 * ChatGPT / Claude web connectors can use it. The ruwa bearer token lives
 * only in this process's environment; MCP clients authenticate with OAuth
 * tokens issued here and never see it.
 *
 * Single user: one password gate, in-memory token stores, full tool scope.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdir } from "node:fs/promises";
import { loadConfig } from "./config.js";
import { handleMcp } from "./mcpHandler.js";
import type { MediaToolConfig } from "./mediaTools.js";
import {
  OAuthStore,
  authorizationServerMetadata,
  handleAuthorizeGet,
  handleAuthorizePost,
  handleRegister,
  handleRevoke,
  handleToken,
  protectedResourceMetadata,
  type OAuthContext,
} from "./oauth.js";
import { ChildProxy } from "./proxy.js";
import { RateLimiter, escapeHtml, sendHtml, sendJson } from "./util.js";

const cfg = loadConfig(process.env);
const store = new OAuthStore();
const loginLimiter = new RateLimiter(5, 60 * 1000); // 5 failed logins / minute / IP
const proxy = new ChildProxy({
  entry: cfg.ruwaMcpEntry,
  ruwaBaseUrl: cfg.ruwaBaseUrl,
  ruwaApiToken: cfg.ruwaApiToken,
  timeoutMs: cfg.requestTimeoutMs,
  onLog: (message) => console.error(`[child] ${message}`),
});
// Gateway-native media tools talk to the ruwa HTTP API directly (multipart
// upload) and read the child's temp files (download bridge). They run only
// behind the /mcp bearer check. The child inherits the process environment,
// so RUWA_MODEL_CACHE_DIR set on the container reaches ruwa-mcp's search.
const media: MediaToolConfig = {
  ruwaBaseUrl: cfg.ruwaBaseUrl,
  ruwaApiToken: cfg.ruwaApiToken,
  downloadDir: cfg.mediaDownloadDir,
  maxMediaBytes: cfg.mediaMaxBytes,
  requestTimeoutMs: cfg.requestTimeoutMs,
};

function clientIp(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? "unknown";
}

function landingPage(): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ruwa MCP gateway</title></head>
<body style="font-family:system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 16px">
<h1>ruwa MCP gateway</h1>
<p>Remote MCP access to a self-hosted ruwa (WhatsApp) instance.</p>
<ul>
<li>MCP endpoint: <code>${escapeHtml(cfg.mcpUrl)}</code></li>
<li>Protected-resource metadata: <code>${escapeHtml(cfg.publicBaseUrl)}/.well-known/oauth-protected-resource</code></li>
<li>Authorization-server metadata: <code>${escapeHtml(cfg.publicBaseUrl)}/.well-known/oauth-authorization-server</code></li>
</ul>
<p>Connect from ChatGPT (Developer Mode custom connector) or Claude (Settings &rarr; Connectors &rarr; Add custom connector) with the MCP endpoint URL above. Sign-in runs the OAuth flow served here.</p>
</body></html>`;
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
  const path = url.pathname;
  const method = req.method ?? "GET";
  const ctx: OAuthContext = { cfg, store, loginLimiter, clientIp: clientIp(req) };

  if (path === "/health" && method === "GET") {
    sendJson(res, 200, { status: "ok" });
    return;
  }
  if (path === "/" && method === "GET") {
    sendHtml(res, 200, landingPage());
    return;
  }
  if (path === "/.well-known/oauth-protected-resource" && method === "GET") {
    sendJson(res, 200, protectedResourceMetadata(cfg));
    return;
  }
  if (
    (path === "/.well-known/oauth-authorization-server" ||
      path === "/oauth/.well-known/oauth-authorization-server") &&
    method === "GET"
  ) {
    sendJson(res, 200, authorizationServerMetadata(cfg));
    return;
  }
  if (path === "/oauth/register" && method === "POST") {
    await handleRegister(req, res, ctx);
    return;
  }
  if (path === "/oauth/authorize" && method === "GET") {
    await handleAuthorizeGet(req, res, ctx, url.searchParams);
    return;
  }
  if (path === "/oauth/authorize" && method === "POST") {
    await handleAuthorizePost(req, res, ctx);
    return;
  }
  if (path === "/oauth/token" && method === "POST") {
    await handleToken(req, res, ctx);
    return;
  }
  if (path === "/oauth/revoke" && method === "POST") {
    await handleRevoke(req, res, ctx);
    return;
  }
  if (path === "/mcp") {
    await handleMcp(req, res, cfg, store, proxy, media);
    return;
  }
  sendJson(res, 404, { error: "not_found" });
}

const server = createServer((req, res) => {
  route(req, res).catch((err: unknown) => {
    console.error(`[http] unhandled route error: ${err instanceof Error ? err.message : String(err)}`);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
  });
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.error(`[gateway] ${signal} — shutting down`);
  await proxy.stop();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

// Fail fast if the ruwa-mcp child cannot spawn, so a bad RUWA_MCP_ENTRY is
// caught at deploy time instead of on the first client request.
await proxy.start();
// Best-effort: make sure the download bridge directory exists. A failure
// here must not take the gateway down — download_file calls will surface
// the problem per-call instead.
await mkdir(cfg.mediaDownloadDir, { recursive: true }).catch((err: unknown) => {
  console.error(
    `[gateway] could not create download dir ${cfg.mediaDownloadDir}: ${err instanceof Error ? err.message : String(err)}`,
  );
});
server.listen(cfg.port, () => {
  console.error(`[gateway] listening on port ${cfg.port}`);
  console.error(`[gateway] MCP endpoint: ${cfg.mcpUrl}`);
  console.error(`[gateway] ruwa API: ${cfg.ruwaBaseUrl} (token held server-side)`);
  console.error(
    `[gateway] media tools: download dir ${cfg.mediaDownloadDir}, max ${cfg.mediaMaxBytes} bytes`,
  );
});
