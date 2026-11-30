import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

/** URL-safe random token (default 32 bytes = 256 bits of entropy). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

/** PKCE S256 code challenge. */
export function sha256Base64url(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("base64url");
}

/**
 * Constant-time string comparison. Both inputs are hashed first so the
 * comparison always runs over equal-length buffers.
 */
export function timingSafeEqualStr(a: string, b: string): boolean {
  const ha = Buffer.from(sha256Hex(a), "utf8");
  const hb = Buffer.from(sha256Hex(b), "utf8");
  return timingSafeEqual(ha, hb);
}

/** Compare a password attempt against a stored SHA-256 hex digest. */
export function verifyPassword(attempt: string, storedSha256Hex: string): boolean {
  const attemptHash = Buffer.from(sha256Hex(attempt), "utf8");
  const stored = Buffer.from(storedSha256Hex, "utf8");
  if (attemptHash.length !== stored.length) return false;
  return timingSafeEqual(attemptHash, stored);
}

/** Escape text for safe interpolation into HTML text or double-quoted attributes. */
export function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Read a request body as text, rejecting when it exceeds maxBytes. */
export function readBodyText(req: IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        fail(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("close", () => fail(new Error("request closed before body was fully read")));
    req.on("error", fail);
  });
}

/** Send a JSON response. */
export function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  const data = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(data),
    ...extraHeaders,
  });
  res.end(data);
}

/** Send an HTML response. */
export function sendHtml(res: ServerResponse, status: number, html: string): void {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": Buffer.byteLength(html),
    "Cache-Control": "no-store",
  });
  res.end(html);
}

/** In-memory sliding-window failure counter (login brute-force throttle). */
export class RateLimiter {
  private failures = new Map<string, number[]>();

  constructor(
    private readonly maxFailures: number,
    private readonly windowMs: number,
  ) {}

  private prune(key: string, now: number): number[] {
    const list = (this.failures.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (list.length === 0) this.failures.delete(key);
    else this.failures.set(key, list);
    return list;
  }

  recordFailure(key: string): void {
    const now = Date.now();
    const list = this.prune(key, now);
    list.push(now);
    this.failures.set(key, list);
  }

  isLimited(key: string): boolean {
    return this.prune(key, Date.now()).length >= this.maxFailures;
  }

  reset(key: string): void {
    this.failures.delete(key);
  }
}
