/**
 * Gateway-native MCP tools for media exchange.
 *
 * Why these exist (Phase-1 finding — see README): ruwa-mcp's `send_media`
 * takes a `file_path` that must be readable by the RUWA SERVER, and its
 * `download_media` writes bytes to a temp file on the MCP SERVER's own disk
 * and returns the path. The MCP client runs in yet another place, so neither
 * path is usable from the client side, and the gateway container and the
 * ruwa container have separate filesystems.
 *
 * The ruwa HTTP API already solves the upload half: besides the path-based
 * `POST /v1/sessions/:id/messages/media`, it offers a multipart variant
 * (`POST /v1/sessions/:id/messages/media/multipart`) that takes the raw
 * bytes plus a metadata JSON part and spools them on ruwa's own disk before
 * running the same send pump. So `gateway_send_media` posts the client's
 * base64 bytes straight to that endpoint — no shared volume, no ruwa-side
 * change. The download half has no byte-returning MCP tool, so
 * `gateway_download_file` reads the temp file `download_media` saved in THIS
 * container (the ruwa-mcp child shares the gateway's filesystem) and returns
 * its content as base64.
 *
 * Both tools run ONLY behind the gateway's OAuth bearer check on POST /mcp
 * (see mcpHandler.ts) — there is no other route to them. Tool failures are
 * reported MCP-style: a result with `isError: true`, mirroring ruwa-mcp's
 * `err()` shape, never a JSON-RPC protocol error.
 */
import { readFile, realpath, stat, unlink } from "node:fs/promises";
import { basename, extname, resolve, sep } from "node:path";

/** JSON-Schema-ish tool definition, as returned by tools/list. */
export interface GatewayToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface MediaToolConfig {
  /** ruwa HTTP API base URL (no trailing slash). */
  ruwaBaseUrl: string;
  /** ruwa bearer token, held server-side only. */
  ruwaApiToken: string;
  /**
   * Directory `gateway_download_file` may read from. Defaults to the OS
   * temp dir, where ruwa-mcp's `download_media` writes. Never an
   * arbitrary-filesystem read: only files directly matching the
   * `ruwa-<id>.<ext>` temp-file pattern inside this root are readable.
   */
  downloadDir: string;
  /** Max decoded bytes accepted (upload) or returned (download). */
  maxMediaBytes: number;
  /** Timeout for the multipart POST to ruwa. */
  requestTimeoutMs: number;
  /** Injectable for tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
}

export class MediaToolError extends Error {}

/** MIME types accepted by ruwa's send pump (same list as the JSON variant). */
const SEND_TYPES = ["image", "video", "audio", "ptt", "voice", "document", "sticker"] as const;
export type SendMediaType = (typeof SEND_TYPES)[number];

function isSendMediaType(value: unknown): value is SendMediaType {
  return typeof value === "string" && (SEND_TYPES as readonly string[]).includes(value);
}

/**
 * Largest /mcp request body to accept. Base64 inflates the media cap by
 * 4/3, so a media call carrying the maximum allowed file is bigger than
 * the plain 10MB JSON cap; the limit scales with the configured media
 * cap (plus 1MB of JSON overhead) and never drops below the 10MB floor.
 */
export function maxRequestBodyBytes(mediaMaxBytes: number): number {
  const floor = 10 * 1024 * 1024;
  return Math.max(floor, Math.ceil((mediaMaxBytes * 4) / 3) + 1024 * 1024);
}

/**
 * Strict base64 decode with a decoded-size cap. Rejects non-alphabet input
 * (Buffer.from is lenient, so validate first) and anything over the cap.
 * Whitespace is stripped so wrapped base64 from clients still decodes.
 */
export function decodeBase64Capped(input: unknown, capBytes: number, field: string): Buffer {
  if (typeof input !== "string" || input.length === 0) {
    throw new MediaToolError(`${field} must be a non-empty base64 string`);
  }
  const compact = input.replace(/\s+/g, "");
  if (compact.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(compact)) {
    throw new MediaToolError(`${field} is not valid base64`);
  }
  const buf = Buffer.from(compact, "base64");
  if (buf.length > capBytes) {
    throw new MediaToolError(
      `${field} decodes to ${buf.length} bytes, over the ${capBytes}-byte limit`,
    );
  }
  return buf;
}

/**
 * Sanitize a caller-supplied filename down to a single safe path segment:
 * no directories, no dot-files, no traversal. Throws on anything that does
 * not survive sanitization as a plausible display name.
 */
export function sanitizeFilename(input: unknown): string {
  if (typeof input !== "string") throw new MediaToolError("filename must be a string");
  const base = basename(input.replace(/\\/g, "/"));
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "");
  if (
    cleaned.length === 0 ||
    cleaned === "." ||
    cleaned === ".." ||
    !/[A-Za-z0-9]/.test(cleaned)
  ) {
    throw new MediaToolError(`filename is not usable: ${JSON.stringify(input)}`);
  }
  return cleaned;
}

const EXTENSION_MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  mp4: "video/mp4",
  mov: "video/quicktime",
  webm: "video/webm",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  opus: "audio/opus",
  oga: "audio/ogg",
  wav: "audio/wav",
  pdf: "application/pdf",
  zip: "application/zip",
  txt: "text/plain",
  bin: "application/octet-stream",
};

/** Guess a content type from a filename extension; never throws. */
export function mimeForFilename(filename: string): string {
  const ext = extname(filename).replace(/^\./, "").toLowerCase();
  return EXTENSION_MIME[ext] ?? "application/octet-stream";
}

/**
 * Resolve a caller-supplied path to a readable download file.
 *
 * Defenses, in order: reject NUL bytes and backslashes; undo up to three
 * rounds of percent-encoding (so `%2e%2e%2f` cannot smuggle `../` past the
 * check); resolve against the download root; canonicalize BOTH paths with
 * realpath (so a symlink inside the root pointing outside is caught);
 * require containment under the root; require the `ruwa-<id>.<ext>` temp
 * filename pattern that download_media writes; require a regular file.
 */
export async function resolveDownloadPath(
  downloadDir: string,
  inputPath: unknown,
): Promise<{ real: string; filename: string }> {
  if (typeof inputPath !== "string" || inputPath.length === 0) {
    throw new MediaToolError("path must be a non-empty string");
  }
  if (inputPath.includes("\0") || inputPath.includes("\\")) {
    throw new MediaToolError("path contains characters that are never valid in a download path");
  }
  let decoded = inputPath;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      break; // Lone "%": keep the raw string; containment still decides.
    }
  }
  const rootReal = await realpath(downloadDir).catch(() => resolve(downloadDir));
  const candidate = resolve(rootReal, decoded);
  const real = await realpath(candidate).catch(() => {
    throw new MediaToolError(`file not found or unreadable: ${basename(decoded)}`);
  });
  if (real !== rootReal && !real.startsWith(rootReal + sep)) {
    throw new MediaToolError("path is outside the download directory");
  }
  const filename = basename(real);
  if (!/^ruwa-[A-Za-z0-9]+\.[A-Za-z0-9]+$/.test(filename)) {
    throw new MediaToolError(
      "path does not name a ruwa download temp file (expected ruwa-<id>.<ext> in the download directory)",
    );
  }
  const info = await stat(real).catch(() => {
    throw new MediaToolError(`file not found or unreadable: ${filename}`);
  });
  if (!info.isFile()) {
    throw new MediaToolError("path is not a regular file");
  }
  return { real, filename };
}

function okResult(data: unknown): Record<string, unknown> {
  return {
    content: [
      {
        type: "text",
        text: typeof data === "string" ? data : JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errorResult(err: unknown): Record<string, unknown> {
  const message = err instanceof Error ? err.message : String(err);
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
  };
}

function requireString(args: Record<string, unknown>, field: string): string {
  const value = args[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new MediaToolError(`${field} must be a non-empty string`);
  }
  return value;
}

function optionalString(args: Record<string, unknown>, field: string): string | undefined {
  const value = args[field];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new MediaToolError(`${field} must be a string`);
  return value;
}

/**
 * gateway_send_media: upload bytes to ruwa's multipart endpoint and send.
 * Returns ruwa's response ({id, timestamp, status:"queued"} for web
 * sessions) verbatim inside the text content.
 */
async function sendMedia(
  cfg: MediaToolConfig,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const sessionId = requireString(args, "session_id");
  const to = requireString(args, "to");
  const type = args.type;
  if (!isSendMediaType(type)) {
    throw new MediaToolError(`type must be one of: ${SEND_TYPES.join(", ")}`);
  }
  const mime = requireString(args, "mime");
  if (!/^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(mime)) {
    throw new MediaToolError(`mime must look like type/subtype, got: ${JSON.stringify(mime)}`);
  }
  const bytes = decodeBase64Capped(args.content_base64, cfg.maxMediaBytes, "content_base64");
  const filename = sanitizeFilename(
    optionalString(args, "filename") ?? `file.${mime.split("/")[1] ?? "bin"}`,
  );
  const caption = optionalString(args, "caption");
  const mentions = args.mentions;
  if (mentions !== undefined && !Array.isArray(mentions)) {
    throw new MediaToolError("mentions must be an array of JIDs");
  }

  const metadata: Record<string, unknown> = { to, type, mime, filename };
  if (caption !== undefined) metadata.caption = caption;
  if (mentions !== undefined) metadata.mentions = mentions;

  const form = new FormData();
  form.append("file", new Blob([bytes], { type: mime }), filename);
  form.append("metadata", JSON.stringify(metadata));

  const fetchFn = cfg.fetchImpl ?? fetch;
  const url = `${cfg.ruwaBaseUrl}/v1/sessions/${encodeURIComponent(sessionId)}/messages/media/multipart`;
  let res: Response;
  try {
    res = await fetchFn(url, {
      method: "POST",
      headers: { authorization: `Bearer ${cfg.ruwaApiToken}` },
      body: form,
      signal: AbortSignal.timeout(cfg.requestTimeoutMs),
    });
  } catch (err) {
    throw new MediaToolError(
      `could not reach the ruwa API: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const text = await res.text();
  if (!res.ok) {
    throw new MediaToolError(`ruwa API HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return okResult(data);
}

/**
 * gateway_download_file: read a download_media temp file and return its
 * content as base64. Single-use: the temp file is removed after a
 * successful read, so repeated downloads do not fill the container disk.
 */
async function downloadFile(
  cfg: MediaToolConfig,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const { real, filename } = await resolveDownloadPath(cfg.downloadDir, args.path);
  const info = await stat(real);
  if (info.size > cfg.maxMediaBytes) {
    throw new MediaToolError(
      `file is ${info.size} bytes, over the ${cfg.maxMediaBytes}-byte limit`,
    );
  }
  const buf = await readFile(real);
  if (buf.length > cfg.maxMediaBytes) {
    throw new MediaToolError(
      `file is ${buf.length} bytes, over the ${cfg.maxMediaBytes}-byte limit`,
    );
  }
  // Best-effort cleanup: a failed unlink must not fail a successful read.
  await unlink(real).catch(() => {});
  return okResult({
    filename,
    content_type: mimeForFilename(filename),
    bytes: buf.length,
    content_base64: buf.toString("base64"),
  });
}

export const GATEWAY_TOOL_DEFINITIONS: GatewayToolDefinition[] = [
  {
    name: "gateway_send_media",
    description:
      "Send media (image/video/audio/ptt/document/sticker) from bytes held by the MCP client. Use this when the file lives in the client's workspace and ruwa cannot see its path — ruwa-mcp's send_media needs a path readable by the ruwa server. The bytes are uploaded to ruwa's multipart endpoint and sent with the same send pump. Returns ruwa's response ({id, timestamp, status}). Content is base64; max decoded size is the gateway's media limit (default 20MB).",
    inputSchema: {
      type: "object",
      properties: {
        session_id: { type: "string" },
        to: { type: "string", description: "recipient: bare phone (no +) or full JID" },
        type: { type: "string", enum: [...SEND_TYPES] },
        content_base64: { type: "string", description: "file content, base64-encoded" },
        mime: { type: "string", description: "MIME type, e.g. image/jpeg" },
        caption: { type: "string" },
        filename: { type: "string", description: "display filename (documents)" },
        mentions: { type: "array", items: { type: "string" } },
      },
      required: ["session_id", "to", "type", "content_base64", "mime"],
      additionalProperties: false,
    },
  },
  {
    name: "gateway_download_file",
    description:
      "Read a file saved by download_media (which returns a path on the MCP server that the client cannot open) and return its content as base64, with filename, content_type, and byte count. The path must name a ruwa-<id>.<ext> temp file inside the gateway's download directory; anything else is rejected. Single-use: the temp file is removed after a successful read. Max file size is the gateway's media limit (default 20MB).",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "path returned by download_media",
        },
      },
      required: ["path"],
      additionalProperties: false,
    },
  },
];

export const GATEWAY_TOOL_NAMES = new Set(GATEWAY_TOOL_DEFINITIONS.map((t) => t.name));

export function isGatewayToolName(name: unknown): name is string {
  return typeof name === "string" && GATEWAY_TOOL_NAMES.has(name);
}

/**
 * Handle a tools/call for a gateway-native tool. Returns an MCP result
 * object (with isError on failure). Throws MediaToolError only for
 * malformed call envelopes, which the caller maps to a protocol error.
 */
export async function handleGatewayToolCall(
  cfg: MediaToolConfig,
  name: string,
  args: unknown,
): Promise<Record<string, unknown>> {
  if (!GATEWAY_TOOL_NAMES.has(name)) {
    throw new MediaToolError(`unknown gateway tool: ${name}`);
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return errorResult(new MediaToolError("arguments must be an object"));
  }
  const record = args as Record<string, unknown>;
  try {
    if (name === "gateway_send_media") return await sendMedia(cfg, record);
    return await downloadFile(cfg, record);
  } catch (err) {
    return errorResult(err);
  }
}

/**
 * Merge the gateway-native definitions into a proxied tools/list result.
 * A child tool that already uses a gateway_ name wins (names must stay
 * unique); the collision is logged and the gateway definition is dropped.
 */
export function mergeToolsList(
  childTools: unknown,
  onCollision?: (name: string) => void,
): unknown[] {
  const tools = Array.isArray(childTools) ? [...childTools] : [];
  const seen = new Set(
    tools
      .map((t) => (t && typeof t === "object" ? (t as { name?: unknown }).name : undefined))
      .filter((n): n is string => typeof n === "string"),
  );
  for (const def of GATEWAY_TOOL_DEFINITIONS) {
    if (seen.has(def.name)) {
      onCollision?.(def.name);
      continue;
    }
    seen.add(def.name);
    tools.push(def);
  }
  return tools;
}
