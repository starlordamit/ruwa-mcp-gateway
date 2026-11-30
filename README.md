# ruwa-mcp-gateway

Remote MCP access to [ruwa](https://github.com/oqva-digital/ruwa) (self-hosted
WhatsApp, Rust HTTP API + MCP), for **ChatGPT / Claude web connectors**.

ruwa ships a first-party MCP server, `ruwa-mcp`, but it is a **local stdio
process** — there is no URL to paste into a web connector, and the MCP spec
says stdio servers should not do OAuth. This gateway bridges the gap:

```
ChatGPT / Claude web connector
        │  MCP over Streamable HTTP (public HTTPS) + OAuth 2.1
        ▼
ruwa-mcp-gateway  ── holds RUWA_API_TOKEN server-side (clients never see it)
        │  JSON-RPC over stdio (persistent child, id-rewriting proxy)
        ▼
ruwa-mcp (node dist/index.js, 48 tools)
        │  bearer-authed REST
        ▼
ruwa  /v1/*  (WhatsApp Web linked device)
```

What the gateway itself implements:

- **MCP endpoint** `POST /mcp` — Streamable HTTP transport (stateless, JSON
  responses) via the official `@modelcontextprotocol/sdk`. Every message is
  forwarded unmodified to the ruwa-mcp child; responses are routed back by
  request id. `initialize`, `notifications`, `tools/list`, `tools/call`, and
  any other method the child supports all pass through.
- **OAuth 2.1 authorization server** — protected-resource metadata (RFC 9728),
  authorization-server metadata (RFC 8414), dynamic client registration
  (RFC 7591), authorization-code + PKCE S256, refresh-token rotation with
  reuse detection, and revocation (RFC 7009). A single-user password gate
  stands in for a login screen.
- **`GET /health`** — `{"status":"ok"}`, no auth (for container healthchecks).

Single user, full tool scope (read + send). No multi-tenancy.

## Run locally

Prerequisites: Node.js 20+, and a built `ruwa-mcp` (pinned commit below).

```sh
# 1. Build ruwa-mcp from the pinned upstream commit (read-only reference)
git clone https://github.com/oqva-digital/ruwa.git /tmp/ruwa-src
git -C /tmp/ruwa-src checkout --detach 8f4ae8701adaa65039c72644f63cbd820a298017
cd /tmp/ruwa-src/mcp && npm ci && npm run build
# entrypoint: /tmp/ruwa-src/mcp/dist/index.js

# 2. Build the gateway
cd /path/to/ruwa-mcp-gateway
npm ci && npm run build

# 3. Run it (values below are LOCAL-TEST placeholders — use real ones in prod)
PORT=8080 \
PUBLIC_BASE_URL=http://localhost:8080 \
RUWA_BASE_URL=http://localhost:8080 \
RUWA_API_TOKEN=<ruwa bearer token> \
RUWA_MCP_ENTRY=/tmp/ruwa-src/mcp/dist/index.js \
GATEWAY_PASSWORD=<a strong password you choose> \
npm start
```

Check `curl http://localhost:8080/health` → `{"status":"ok"}`.

## Environment variables

| Variable | Required | Default | What |
|---|---|---|---|
| `PORT` | no | `8080` | TCP port to listen on. |
| `PUBLIC_BASE_URL` | no | `http://localhost:$PORT` | Canonical public origin. Used as the OAuth `resource`, in all metadata, and as the token audience. **Must be the public HTTPS URL in production** (e.g. `https://ruwa-mcp.clyromedia.cloud`). |
| `RUWA_BASE_URL` | no | `http://localhost:8080` | ruwa HTTP API base URL, as reachable from this process/container. |
| `RUWA_API_TOKEN` | **yes** | — | ruwa bearer token. Held server-side only; never sent to MCP clients, never logged, never baked into the image. The gateway refuses to start without it. |
| `RUWA_MCP_ENTRY` | **yes** | — | Absolute path to the built ruwa-mcp entrypoint (`dist/index.js`). Must exist at startup. |
| `GATEWAY_PASSWORD` | **yes** | — | Single-user password for the OAuth login/consent page. Only its SHA-256 digest is kept in memory. The gateway refuses to start without it. |
| `REQUEST_TIMEOUT_MS` | no | `30000` | Per-request timeout for proxied MCP calls. |

## Tests

```sh
npm test
```

`npm test` builds the gateway, then runs `test/e2e.mjs`, which uses **dummy
values only** (`test-token` / `test-password`). It builds a real `ruwa-mcp`
from a copy of the reference clone (override the source with
`RUWA_MCP_SOURCE`), starts a stub ruwa API (canned `/v1/sessions`, requires
the dummy bearer token), starts the gateway, and drives the whole flow over
HTTP: both metadata documents → DCR → login page → password + PKCE authorize
→ code exchange → `initialize` / `tools/list` (48 tools) / `tools/call
list_sessions` (proves proxying + server-side token use) → negative cases
(no token → 401 + `WWW-Authenticate`, bogus token, wrong PKCE verifier,
reused code, unregistered redirect_uri, concurrent duplicate ids) → the same
flow through the SDK's own Streamable HTTP client → refresh rotation, reuse
detection (revokes the token family), and revocation. 46 checks, exit 0 on
pass.

## Deploy (Dokploy)

1. Push this directory to a git repo (standalone — the Dockerfile clones
   ruwa itself at build time).
2. In Dokploy: **Create Service → Application**, point it at the repo,
   Dockerfile path `./Dockerfile`.
3. Set the environment variables: `PUBLIC_BASE_URL` (the public HTTPS URL),
   `RUWA_BASE_URL` (ruwa as reachable from this container — the Dokploy
   internal service hostname or the public ruwa URL), `RUWA_API_TOKEN`
   (same value as the ruwa service's), `RUWA_MCP_ENTRY` (already defaulted
   in the image to `/app/ruwa-mcp/dist/index.js`; override only if you
   change the image layout), `GATEWAY_PASSWORD` (choose a strong one).
4. Add the domain with HTTPS on. The deployment this was built for uses
   `https://ruwa-mcp.clyromedia.cloud`: create the DNS A record for the
   subdomain pointing at the server IP first, then Add Domain in Dokploy
   with HTTPS enabled (Let's Encrypt via HTTP challenge already works
   server-wide). `PUBLIC_BASE_URL` must match the domain exactly.
5. Restart behavior: all OAuth state (registrations, codes, tokens) lives
   in memory, so a gateway restart or redeploy logs every connected client
   out. Reconnecting is one password approval — clients re-register
   automatically via DCR.

## Connect from ChatGPT / Claude

Both clients discover auth automatically — no manual OAuth configuration:

- **ChatGPT**: Settings → Connectors → Advanced settings → turn on
  **Developer Mode** → Create → name it, paste the MCP endpoint URL
  (`https://ruwa-mcp.clyromedia.cloud/mcp`), choose OAuth authentication →
  sign in on the gateway page with `GATEWAY_PASSWORD` and approve.
- **Claude**: Settings → Connectors → Add custom connector → paste the MCP
  endpoint URL → complete the OAuth sign-in with the gateway password.

The connector requests scopes `whatsapp:read whatsapp:send whatsapp:manage`.
After approval, ask e.g. *"which ruwa sessions are connected?"*. The WhatsApp
session itself must already be paired (QR scan in the ruwa Console) before
any send tool can deliver.

## Security notes

- **Password gate**: one password, compared in constant time against a
  SHA-256 digest; the raw password is never stored or logged. Failed logins
  are rate-limited to 5 per minute per IP.
- **Tokens**: authorization codes are random 256-bit, single-use, 10-minute
  expiry; access tokens 1 hour; refresh tokens 30 days with rotation on
  every use. Presenting an already-rotated refresh token is treated as
  theft and revokes the whole token family. Token responses carry
  `Cache-Control: no-store`. Unauthenticated `/mcp` calls get a `401` with
  an RFC 9728 `WWW-Authenticate` challenge naming the metadata URL.
- **Redirect safety**: authorization redirects only to a `redirect_uri`
  that exactly matches a URI registered for that client (DCR validates
  https, or http loopback). Unknown clients and mismatched redirect URIs
  get an error page, never a redirect. PKCE S256 is mandatory.
- **Scope model**: consent grants all three scopes; tokens carry them;
  `/mcp` accepts any valid token (enforcement happens at issuance).
- **Secrets**: the ruwa bearer token is injected into the child process
  environment only. It is never sent to MCP clients, never logged, and
  never baked into the Docker image.
- **Child process**: one persistent ruwa-mcp child per gateway, with
  request-id rewriting so concurrent clients can never receive each
  other's responses; a dead child restarts on demand (with a crash-loop
  backoff); each proxied call times out after 30s instead of hanging. The
  child's stderr is forwarded truncated; protocol content is never logged.
- **Scope of power**: full tools means a connected ChatGPT/Claude can
  **send WhatsApp messages** from the paired number after the owner's OAuth
  approval. Each tool call is confirmed in the client's own UI. There is
  no per-message approval inside the gateway — the OAuth approval is the
  gate. Use the password accordingly.
- **Transport**: stateless Streamable HTTP with JSON responses (no session
  ids). `GET /mcp` returns 405 (no server-initiated message stream) and
  `DELETE /mcp` is unsupported; both are permitted by the spec.

## Pinned versions

- ruwa commit: `8f4ae8701adaa65039c72644f63cbd820a298017` (ruwa 0.5.0 sync,
  2026-09-16). To bump: change `ARG RUWA_COMMIT` in the Dockerfile and
  rebuild; re-run `npm test` against the new commit.
- `@modelcontextprotocol/sdk`: `1.29.0` exact — the version ruwa-mcp's
  `^1.12.0` range resolves to, so gateway and child speak the same
  protocol. Bumping the SDK means re-running the full E2E suite.

## File layout

```
Dockerfile            # builds ruwa-mcp (pinned commit) + gateway, node:24-slim
src/
  index.ts            # entrypoint: routing, startup, graceful shutdown
  config.ts           # env config, fail-fast validation (no secret defaults)
  oauth.ts            # OAuth 2.1 AS: stores, DCR, authorize, token, revoke
  loginPage.ts        # server-rendered password + consent page (escaped)
  proxy.ts            # persistent ruwa-mcp child, id-rewriting JSON-RPC proxy
  mcpHandler.ts       # /mcp: bearer check, SDK Streamable HTTP transport
  util.ts             # tokens, hashes, constant-time compare, HTTP helpers
test/
  e2e.mjs            # full end-to-end suite (npm test), dummy values only
```
