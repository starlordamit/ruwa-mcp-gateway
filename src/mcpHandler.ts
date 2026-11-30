import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  type JSONRPCMessage,
} from "@modelcontextprotocol/sdk/types.js";
import type { GatewayConfig } from "./config.js";
import {
  handleGatewayToolCall,
  isGatewayToolName,
  maxRequestBodyBytes,
  mergeToolsList,
  type MediaToolConfig,
} from "./mediaTools.js";
import type { OAuthStore } from "./oauth.js";
import type { ChildProxy } from "./proxy.js";
import { readBodyText } from "./util.js";

/**
 * POST /mcp — the remote MCP endpoint.
 *
 * Auth runs before the body is read. Authenticated requests are handed to a
 * fresh stateless StreamableHTTPServerTransport (per HTTP request, as the SDK
 * documents for stateless mode). Most messages are forwarded to the shared
 * ruwa-mcp child via the proxy; two cases are handled in the gateway itself
 * (still behind the same bearer check — there is no other route to them):
 * `tools/list` responses gain the gateway-native media tools, and
 * `tools/call` for a `gateway_*` tool is answered locally. The transport
 * resolves the HTTP response as JSON once every forwarded request has its
 * response; the proxy's timeout guarantees a request always gets an answer,
 * so no HTTP request can hang.
 */
export async function handleMcp(
  req: IncomingMessage,
  res: ServerResponse,
  cfg: GatewayConfig,
  store: OAuthStore,
  proxy: ChildProxy,
  media: MediaToolConfig,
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
    // The body cap must admit the largest legitimate media call: base64
    // inflates decoded bytes by 4/3, plus JSON overhead. See
    // maxRequestBodyBytes: the floor stays 10MB for non-media traffic.
    text = await readBodyText(req, maxRequestBodyBytes(cfg.mediaMaxBytes));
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
    // when send() delivers every pending response. dispatch() always
    // settles (proxy timeout included), so every request is answered once.
    void (async () => {
      try {
        const response = await dispatchMessage(message, proxy, media);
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

/**
 * Route one JSON-RPC message. Returns the response message, or undefined
 * for notifications / client responses (nothing to send back).
 *
 * Gateway-native handling (tools/list merge, gateway_* tools/call) happens
 * here, after the bearer check in handleMcp — never for unauthenticated
 * requests. Everything else is forwarded to the ruwa-mcp child untouched.
 */
async function dispatchMessage(
  message: JSONRPCMessage,
  proxy: ChildProxy,
  media: MediaToolConfig,
): Promise<JSONRPCMessage | undefined> {
  if (isJSONRPCRequest(message)) {
    if (message.method === "tools/list") {
      const response = await proxy.forward(message);
      if (response !== undefined && isJSONRPCResultResponse(response)) {
        const result = response.result as { tools?: unknown };
        return {
          ...response,
          result: {
            ...result,
            tools: mergeToolsList(result.tools, (name) =>
              console.error(`[mcp] gateway tool name collision, dropping gateway tool: ${name}`),
            ),
          },
        } as JSONRPCMessage;
      }
      return response;
    }

    if (message.method === "tools/call") {
      const params = message.params as { name?: unknown; arguments?: unknown } | undefined;
      const name = params?.name;
      if (isGatewayToolName(name)) {
        const result = await handleGatewayToolCall(media, name, params?.arguments);
        return { jsonrpc: "2.0", id: message.id, result } as JSONRPCMessage;
      }
      if (typeof name === "string" && name.startsWith("gateway_")) {
        return {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32602, message: `Unknown gateway tool: ${name}` },
        } as JSONRPCMessage;
      }
    }
  }
  const forwarded = await proxy.forward(message);
  return forwarded;
}
