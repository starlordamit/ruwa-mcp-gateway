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
        │  + 2 gateway-native tools (media upload/download, see below)
        ▼
ruwa-mcp (node dist/index.js, 48 tools)
        │  bearer-authed REST
        ▼
ruwa  /v1/*  (WhatsApp Web linked device)
```

What the gateway itself implements:

- **MCP endpoint** `POST /mcp` — Streamable HTTP transport (stateless, JSON
  responses) via the official `@modelcontextprotocol/sdk`. Messages are
  forwarded to the ruwa-mcp child, except `tools/list` (the gateway appends
  its own media tools to the child's list, de-duplicated by name) and
  `tools/call` for a `gateway_*` tool (answered locally). `initialize`,
  notifications, and any other method the child supports pass through
  untouched.
- **Gateway-native media tools** — `gateway_send_media` and
  `gateway_download_file` (see below). They exist because ruwa-mcp's media
  tools trade in server-local filesystem paths, which a remote client
  cannot use.
- **Semantic search support** — the Docker image bakes in ruwa-mcp's
  optional local embedding model, so `search_conversations` /
  `reindex_conversations` work out of the box (see below).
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

## Gateway-native media tools

ruwa-mcp's media tools assume the caller shares a filesystem with the ruwa
server, which a remote connector never does:

- `send_media` takes `file_path`, which must be readable **by the ruwa
  server**. A file created in the client's workspace is not.
- `download_media` downloads the bytes and returns a path to a temp file
  **on the MCP server's disk**. The client cannot open that path.

The gateway closes both gaps with two tools of its own, merged into
`tools/list` alongside the 48 proxied ones (names are `gateway_` prefixed,
so they can never collide with ruwa-mcp's). Both run behind the same OAuth
bearer check as everything else on `/mcp`.

**Why no shared volume is needed.** The ruwa HTTP API already has a
multipart variant of the media send,
`POST /v1/sessions/:id/messages/media/multipart`, which accepts the raw
bytes plus a metadata JSON part and spools them on ruwa's own disk before
running the same send pump as the path-based variant. The gateway posts
the client's bytes straight there, so nothing has to be mounted into both
containers. (The path-based `send_media` stays available for files that
already live on the ruwa server's disk; `RUWA_MEDIA_BASE_DIR`, if set on
the ruwa service, confines which paths it may read — it does not affect
the multipart route.)

### `gateway_send_media`

Send media from bytes held by the client.

| Arg | Required | What |
|---|---|---|
| `session_id` | yes | ruwa session id |
| `to` | yes | recipient: bare phone (no `+`) or full JID |
| `type` | yes | `image` \| `video` \| `audio` \| `ptt` \| `voice` \| `document` \| `sticker` |
| `content_base64` | yes | file content, base64-encoded (max decoded size: the media limit, default 20MB) |
| `mime` | yes | MIME type, e.g. `image/jpeg` |
| `caption` | no | caption |
| `filename` | no | display filename (documents); sanitized to one safe segment |
| `mentions` | no | array of JIDs to @mention |

Returns ruwa's response verbatim: `{id, timestamp, status: "queued"}` for
web sessions (`"sent"` for cloud sessions). Typical flow: create the file
in the client workspace → `gateway_send_media` with its base64 → done. No
`send_media` call is involved.

### `gateway_download_file`

Read a file `download_media` saved and return its content as base64.

| Arg | Required | What |
|---|---|---|
| `path` | yes | the path `download_media` returned |

Returns `{filename, content_type, bytes, content_base64}`. Typical flow:
`download_media` → `gateway_download_file(path)` → use the base64.

Safety rules (both tools, enforced in the gateway):

- **Size cap**: 20MB decoded by default (`GATEWAY_MEDIA_MAX_BYTES`).
  Oversize input is rejected with a clear error naming the size — never
  truncated. The `/mcp` request-body limit scales with this cap, since a
  full-size media call carries ~4/3× the cap in base64 (floor 10MB).
- **Allowed roots**: `gateway_download_file` reads ONLY files matching
  the `ruwa-<id>.<ext>` temp-file pattern inside the download directory
  (default: the OS temp dir, where the ruwa-mcp child writes; override
  with `GATEWAY_DOWNLOAD_DIR`). Path traversal — including percent-encoded
  variants — backslashes, NUL bytes, and symlinks escaping the root are
  rejected, and the check canonicalizes both paths before comparing.
  Nothing else on the filesystem is readable through these tools.
- **Single-use downloads**: the temp file is removed after a successful
  read, so repeated downloads cannot fill the container disk. Re-run
  `download_media` to fetch again.
- **Failures** are MCP `isError` results with a plain message, mirroring
  ruwa-mcp's error shape — never a protocol error, and never a stack trace
  or path leak beyond the file's basename.

## Semantic search

ruwa-mcp's `search_conversations` / `reindex_conversations` run a LOCAL
embedding model (ONNX, CPU) via the optional `@huggingface/transformers`
package, which upstream deliberately keeps out of the default install. The
gateway image bakes it in: the Dockerfile runs ruwa-mcp's opt-in setup
step after the production prune (prune would otherwise delete the
unsaved runtime package), pre-downloads the default model
(`Xenova/multilingual-e5-small`, ~200MB) into `/app/ruwa-models`, and
sets `RUWA_MODEL_CACHE_DIR` to that path so the ruwa-mcp child — which
inherits the container environment — finds it at run time. The files are
owned by the runtime user, so a lazy re-download fallback can also write
there.

One consequence to know: the model survives redeploys (it is in the
image), but the search **index** does not. The index is a per-session
JSON file the child writes under its home cache
(`~/.cache/ruwa-mcp`, override with `RUWA_MCP_INDEX_DIR`), and a redeploy
creates a fresh container filesystem. **After every redeploy, run
`reindex_conversations` once per session** (or just call
`search_conversations` — it builds the index lazily on first use, embedding
only messages newer than the stored cursor). Nothing leaves the host:
embeddings are computed locally.

## Environment variables

| Variable | Required | Default | What |
|---|---|---|---|
| `PORT` | no | `8080` | TCP port to listen on. |
| `PUBLIC_BASE_URL` | no | `http://localhost:$PORT` | Canonical public origin. Used as the OAuth `resource`, in all metadata, and as the token audience. **Must be the public HTTPS URL in production** (e.g. `https://ruwa-mcp.clyromedia.cloud`). |
| `RUWA_BASE_URL` | no | `http://localhost:8080` | ruwa HTTP API base URL, as reachable from this process/container. |
| `RUWA_API_TOKEN` | **yes** | — | ruwa bearer token. Held server-side only; never sent to MCP clients, never logged, never baked into the image. The gateway refuses to start without it. |
| `RUWA_MCP_ENTRY` | **yes** | — | Absolute path to the built ruwa-mcp entrypoint (`dist/index.js`). Must exist at startup. |
| `GATEWAY_PASSWORD` | **yes** | — | Single-user password for the OAuth login/consent page. Only its SHA-256 digest is kept in memory. The gateway refuses to start without it. |
| `REQUEST_TIMEOUT_MS` | no | `30000` | Per-request timeout for proxied MCP calls, and for the gateway's multipart POST to ruwa. |
| `GATEWAY_DOWNLOAD_DIR` | no | OS temp dir | Directory `gateway_download_file` may read ruwa temp files from. Must be absolute. Only `ruwa-<id>.<ext>` files inside it are readable. |
| `GATEWAY_MEDIA_MAX_BYTES` | no | `20971520` (20MB) | Max decoded bytes for `gateway_send_media` input and `gateway_download_file` output. Positive integer, max 256MiB. |
| `RUWA_MODEL_CACHE_DIR` | no | `$HOME/.cache/ruwa-mcp/models` | Embedding-model cache for ruwa-mcp semantic search. The Docker image sets it to `/app/ruwa-models` (baked-in model); override only if you build your own image layout. |
| `RUWA_MCP_INDEX_DIR` | no | `$HOME/.cache/ruwa-mcp` | Where ruwa-mcp persists the per-session search index. Ephemeral in the container unless mounted persistently — see the semantic-search section. |

## Tests

```sh
npm test
```

`npm test` builds the gateway, then runs `test/e2e.mjs` (61 checks) and
`test/unit.mjs` (24 checks), which use **dummy
values only** (`test-token` / `test-password`). The E2E suite builds a real `ruwa-mcp`
from a copy of the reference clone (override the source with
`RUWA_MCP_SOURCE`), starts a stub ruwa API (canned `/v1/sessions`, requires
the dummy bearer token, plus the multipart media endpoint), starts the gateway, and drives the whole flow over
HTTP: both metadata documents → DCR → login page → password + PKCE authorize
→ code exchange → `initialize` / `tools/list` (50 tools: 48 proxied + 2
gateway-native) / `tools/call
list_sessions` (proves proxying + server-side token use) → gateway media
tools against the stub (multipart upload with server-side auth, size and
traversal rejection, download round-trip) → negative cases
(no token → 401 + `WWW-Authenticate`, bogus token, wrong PKCE verifier,
reused code, unregistered redirect_uri, concurrent duplicate ids) → the same
flow through the SDK's own Streamable HTTP client → refresh rotation, reuse
detection (revokes the token family), and revocation. The unit suite covers
the media-tool helpers (base64/filename/path safety, merge rules, stubbed
multipart send), and proves the child process inherits the container
environment (including `RUWA_MODEL_CACHE_DIR`) via a stub child entrypoint.
Both suites exit 0 on pass.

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
5. No volume mounts are needed for the media tools: uploads go to ruwa
   over HTTP (multipart), and downloads are read from the gateway
   container's own temp dir. No `RUWA_MEDIA_BASE_DIR` change is needed on
   the ruwa service for the gateway tools (it only confines the
   path-based `send_media`).
6. After every redeploy, re-run `reindex_conversations` once per session
   through the connector: the search index is ephemeral (see the
   semantic-search section), while the model itself is in the image.
   Also note restart behavior: all OAuth state (registrations, codes, tokens) lives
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
- **Media tools**: `gateway_download_file` reads only `ruwa-<id>.<ext>`
  temp files inside one configured directory (default OS temp dir), after
  canonicalizing both paths; traversal, encoded traversal, and symlink
  escapes are rejected, and oversize files are refused without returning
  content. `gateway_send_media` validates type, MIME, base64, and size
  before any network call. Both tools are reachable only through the
  authenticated `/mcp` endpoint, with the same bearer check as the
  proxied tools.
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
Dockerfile            # builds ruwa-mcp (pinned commit) + gateway, node:24-slim;
                      # bakes in the optional embedding model for semantic search
src/
  index.ts            # entrypoint: routing, startup, graceful shutdown
  config.ts           # env config, fail-fast validation (no secret defaults)
  oauth.ts            # OAuth 2.1 AS: stores, DCR, authorize, token, revoke
  loginPage.ts        # server-rendered password + consent page (escaped)
  proxy.ts            # persistent ruwa-mcp child, id-rewriting JSON-RPC proxy
  mcpHandler.ts       # /mcp: bearer check, SDK Streamable HTTP transport,
                      # tools/list merge + gateway_* tools/call dispatch
  mediaTools.ts       # gateway-native media tools: multipart send, download
                      # bridge, path safety, size caps
  util.ts             # tokens, hashes, constant-time compare, HTTP helpers
test/
  e2e.mjs            # full end-to-end suite (npm test), dummy values only
  unit.mjs           # unit tests: media helpers, merge rules, child env
```
