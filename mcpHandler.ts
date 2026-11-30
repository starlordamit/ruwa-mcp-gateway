import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isJSONRPCRequest, type JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { GatewayConfig } from "./config.js";
import type { OAuthStore } from "./oauth.js";
import type { ChildProxy } from "./proxy.js";
import { readBodyText } from "./util.js";

const MAX_MCP_BODY_BYTES = 10 * 1024 * 1024;

/**
 * POST /mcp — the remote MCP endpoint.
 *
 * Auth runs before the body is read. Authenticated requests are handed to a
 * fresh stateless StreamableHTTPServerTransport (per HTTP request, as the SDK
 * documents for stateless mode), whose messages are forwarded to the shared
 * ruwa-mcp child via the proxy. The transport resolves the HTTP response as
 * JSON once every forwarded request has its response; the proxy's timeout
 * guarantees a request always gets an answer, so no HTTP request can hang.
 */
export async function handleMcp(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: GatewayConfig,
  store: OAuthStore,
  proxy: ChildProxy,
): Promise<void> {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "authorization, content-type, mcp-protocol-version, mcp-session-id",
  );
  res.setHeader("Access-Control-Expose-Headers", "WWW-Authenticate, Mcp-Session-Id, Mcp-Protocol-Version");
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }
  if (req.method !== "POST") {
    // The gateway has no server-initiated messages, so the GET SSE stream and
    // session termination (DELETE) are not supported. 405 is permitted here.
    res.setHeader("Allow", "POST, OPTIONS");
    res.writeHead(405, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "method_not_allowed", error_description: "Only POST is supported on /mcp." }));
    return;
  }

  // Authenticate first: a missing/invalid/expired token gets a 401 carrying
  // the RFC 9728 challenge that tells the client where to run OAuth.
  const auth = req.headers.authorization ?? "";
  const bearer = /^Bearer (.+)$/.exec(auth);
  const tokenRecord = bearer ? store.verifyAccessToken(bearer[1]) : null;
  if (!tokenRecord) {
    res.setHeader(
      "WWW-Authenticate",
      `Bearer error="invalid_token", resource_metadata="${cfg.publicBaseUrl}/.well-known/oauth-protected-resource", scope="whatsapp:read whatsapp:send whatsapp:manage"`,
    );
    res.writeHead(401, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify({ error: "invalid_token", error_description: "A valid OAuth access token is required." }));
    return;
  }

  let text: string;
  try {
    text = await readBodyText(req, MAX_MCP_BODY_BYTES);
  } catch {
    res.writeHead(413, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "payload_too_large" }));
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error: request body is not valid JSON" },
      }),
    );
    return;
  }

  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless: no session ids, no session state
    enableJsonResponse: true, // plain JSON responses instead of SSE streams
  });
  transport.onerror = (err) => console.error(`[mcp] transport error: ${err.message}`);
  transport.onmessage = (message: JSONRPCMessage) => {
    // Deliberately fire-and-forget: the transport resolves the HTTP response
    // when send() delivers every pending response. proxy.forward() always
    // settles (timeout included), so every request is answered exactly once.
    void (async () => {
      try {
        const response = await proxy.forward(message);
        if (response !== undefined) await transport.send(response);
      } catch (err) {
        if (isJSONRPCRequest(message)) {
          try {
            await transport.send({
              jsonrpc: "2.0",
              id: message.id,
              error: { code: -32000, message: `Upstream MCP server error: ${(err as Error).message}` },
            });
          } catch {
            // The HTTP response is already gone; nothing left to do.
          }
        }
      }
    })();
  };

  try {
    await transport.handleRequest(req, res, parsed);
  } catch (err) {
    console.error(`[mcp] handleRequest failed: ${(err as Error).message}`);
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "internal_error" }));
    }
  }
}
