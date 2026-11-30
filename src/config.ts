import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute } from "node:path";
import { sha256Hex } from "./util.js";

export interface GatewayConfig {
  /** TCP port to listen on. */
  port: number;
  /** Canonical public origin, no trailing slash (e.g. https://ruwa-mcp.example.com). */
  publicBaseUrl: string;
  /** Canonical MCP endpoint URL: publicBaseUrl + "/mcp". Used as OAuth `resource`. */
  mcpUrl: string;
  /** OAuth issuer: publicBaseUrl + "/oauth". */
  issuer: string;
  /** ruwa HTTP API base URL (no trailing slash). */
  ruwaBaseUrl: string;
  /** ruwa bearer token, held server-side only; never sent to MCP clients. */
  ruwaApiToken: string;
  /** Absolute path to the built ruwa-mcp entrypoint (dist/index.js). */
  ruwaMcpEntry: string;
  /** SHA-256 hex digest of GATEWAY_PASSWORD. The raw password is never stored. */
  gatewayPasswordHash: string;
  /** Per-request timeout for proxied MCP calls (ms). */
  requestTimeoutMs: number;
  /** Directory gateway_download_file may read ruwa temp files from. */
  mediaDownloadDir: string;
  /** Max decoded bytes for gateway media tools (upload + download). */
  mediaMaxBytes: number;
}

function parsePort(raw: string | undefined, fallback: number): number {
  const n = Number.parseInt(raw ?? String(fallback), 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`PORT must be an integer between 1 and 65535, got: ${raw}`);
  }
  return n;
}

/**
 * Load configuration from the environment, failing fast with a clear message
 * when a required secret is missing. No secret ever gets a default value.
 */
export function loadConfig(env: NodeJS.ProcessEnv): GatewayConfig {
  const port = parsePort(env.PORT, 8080);

  const rawBase = (env.PUBLIC_BASE_URL ?? `http://localhost:${port}`).replace(/\/+$/, "");
  try {
    const u = new URL(rawBase);
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("not http(s)");
  } catch {
    throw new Error(`PUBLIC_BASE_URL is not a valid http(s) URL: ${rawBase}`);
  }
  const publicBaseUrl = rawBase;

  const ruwaApiToken = env.RUWA_API_TOKEN;
  if (!ruwaApiToken) {
    throw new Error("RUWA_API_TOKEN is required (ruwa bearer token, held server-side only).");
  }
  const gatewayPassword = env.GATEWAY_PASSWORD;
  if (!gatewayPassword) {
    throw new Error(
      "GATEWAY_PASSWORD is required (single-user password gate for the OAuth login page; refusing to start without one).",
    );
  }
  const ruwaMcpEntry = env.RUWA_MCP_ENTRY;
  if (!ruwaMcpEntry) {
    throw new Error("RUWA_MCP_ENTRY is required (absolute path to the built ruwa-mcp dist/index.js).");
  }
  if (!existsSync(ruwaMcpEntry)) {
    throw new Error(`RUWA_MCP_ENTRY does not exist: ${ruwaMcpEntry}`);
  }

  const requestTimeoutMs = Number.parseInt(env.REQUEST_TIMEOUT_MS ?? "30000", 10);
  if (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs <= 0) {
    throw new Error(`REQUEST_TIMEOUT_MS must be a positive integer, got: ${env.REQUEST_TIMEOUT_MS}`);
  }

  const mediaDownloadDir = env.GATEWAY_DOWNLOAD_DIR ?? tmpdir();
  if (!isAbsolute(mediaDownloadDir)) {
    throw new Error(`GATEWAY_DOWNLOAD_DIR must be an absolute path, got: ${mediaDownloadDir}`);
  }
  const mediaMaxBytes = Number.parseInt(env.GATEWAY_MEDIA_MAX_BYTES ?? String(20 * 1024 * 1024), 10);
  if (
    !Number.isInteger(mediaMaxBytes) ||
    mediaMaxBytes <= 0 ||
    mediaMaxBytes > 256 * 1024 * 1024
  ) {
    throw new Error(
      `GATEWAY_MEDIA_MAX_BYTES must be a positive integer up to 256MiB, got: ${env.GATEWAY_MEDIA_MAX_BYTES}`,
    );
  }

  return {
    port,
    publicBaseUrl,
    mcpUrl: `${publicBaseUrl}/mcp`,
    issuer: `${publicBaseUrl}/oauth`,
    ruwaBaseUrl: (env.RUWA_BASE_URL ?? "http://localhost:8080").replace(/\/+$/, ""),
    ruwaApiToken,
    ruwaMcpEntry,
    gatewayPasswordHash: sha256Hex(gatewayPassword),
    requestTimeoutMs,
    mediaDownloadDir,
    mediaMaxBytes,
  };
}
