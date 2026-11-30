import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as readline from "node:readline";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { isJSONRPCErrorResponse, isJSONRPCRequest, isJSONRPCResultResponse } from "@modelcontextprotocol/sdk/types.js";

/**
 * Owns one long-lived ruwa-mcp child process and forwards JSON-RPC messages
 * to it over newline-delimited stdio.
 *
 * Design choice (documented): a single persistent child, not one child per
 * HTTP request. Spawning per request would also be correct, but a persistent
 * child is faster and keeps the child's own caches warm. Correctness across
 * concurrent HTTP requests comes from request-id rewriting: every forwarded
 * request gets a gateway-unique internal id, and the original id is restored
 * in the response, so two clients using the same id can never have their
 * responses mixed up. A dead child is restarted on demand.
 */

interface Pending {
  originalId: unknown;
  resolve: (msg: JSONRPCMessage) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface ChildProxyOptions {
  entry: string;
  ruwaBaseUrl: string;
  ruwaApiToken: string;
  timeoutMs: number;
  onLog: (message: string) => void;
}

export class ChildProxy {
  private child: ChildProcessWithoutNullStreams | null = null;
  private pending = new Map<string, Pending>();
  private seq = 0;
  private starting: Promise<void> | null = null;
  private stopped = false;
  private spawnedAt = 0;
  private quickDeaths = 0;

  constructor(private readonly opts: ChildProxyOptions) {}

  /** Start the child eagerly (fail fast if the entrypoint cannot spawn). */
  async start(): Promise<void> {
    await this.ensureRunning();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const child = this.child;
    this.child = null;
    this.failAllPending(new Error("gateway is shutting down"));
    if (child && child.exitCode === null) {
      child.kill("SIGTERM");
      setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 1000).unref();
    }
  }

  /**
   * Forward one parsed JSON-RPC message. Requests resolve with the child's
   * response (original id restored). Notifications and client responses are
   * forwarded fire-and-forget and resolve to undefined.
   */
  async forward(message: JSONRPCMessage): Promise<JSONRPCMessage | undefined> {
    if (!isJSONRPCRequest(message)) {
      // Notification (or a client-side response): no reply is expected.
      await this.ensureRunning();
      this.writeLine(JSON.stringify(message));
      return undefined;
    }
    const internalId = `gw-${++this.seq}`;
    const originalId = message.id;
    const wire = { ...message, id: internalId } as JSONRPCMessage;
    await this.ensureRunning();
    return new Promise<JSONRPCMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(internalId);
        reject(new Error(`upstream MCP server did not respond within ${this.opts.timeoutMs} ms`));
      }, this.opts.timeoutMs);
      timer.unref();
      this.pending.set(internalId, { originalId, resolve, reject, timer });
      try {
        this.writeLine(JSON.stringify(wire));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(internalId);
        reject(err as Error);
      }
    });
  }

  private async ensureRunning(): Promise<void> {
    if (this.child && this.child.exitCode === null) return;
    if (this.stopped) throw new Error("gateway is shutting down");
    if (!this.starting) {
      this.starting = this.spawn().finally(() => {
        this.starting = null;
      });
    }
    await this.starting;
  }

  private async spawn(): Promise<void> {
    // Crash-loop guard: if the child keeps dying immediately, back off briefly
    // instead of respawning in a hot loop.
    if (this.quickDeaths >= 5) {
      await new Promise((r) => setTimeout(r, 1000));
      this.quickDeaths = 0;
    }
    const child = spawn("node", [this.opts.entry], {
      env: {
        ...process.env,
        RUWA_BASE_URL: this.opts.ruwaBaseUrl,
        RUWA_API_TOKEN: this.opts.ruwaApiToken,
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.spawnedAt = Date.now();

    // The child's stdout is protocol traffic: one JSON message per line.
    // A line that is not JSON is ignored (never logged: it could contain data).
    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on("line", (line) => this.onChildLine(line));
    // The child's stderr is diagnostics only. Truncate lines; the child never
    // prints secrets there, and we never log stdin/stdout content.
    const errRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
    errRl.on("line", (line) => this.opts.onLog(line.slice(0, 500)));

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      child.once("spawn", () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      child.once("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
        this.opts.onLog(`child process error: ${err.message}`);
      });
    });

    child.once("exit", (code, signal) => {
      if (this.child === child) this.child = null;
      const diedQuickly = Date.now() - this.spawnedAt < 2000;
      this.quickDeaths = diedQuickly ? this.quickDeaths + 1 : 0;
      this.opts.onLog(`ruwa-mcp child exited (code=${code}, signal=${signal}); will restart on demand`);
      this.failAllPending(new Error("upstream MCP server exited"));
    });
  }

  private onChildLine(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // Not protocol traffic; ignore.
    }
    if (!msg || typeof msg !== "object") return;
    const m = msg as JSONRPCMessage;
    if (isJSONRPCResultResponse(m) || isJSONRPCErrorResponse(m)) {
      const pending = this.pending.get(String(m.id));
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(String(m.id));
        // Restore the id the HTTP client originally sent.
        pending.resolve({ ...m, id: pending.originalId } as JSONRPCMessage);
      }
      // Late responses (after a timeout) have no pending entry: drop them.
      return;
    }
    if (isJSONRPCRequest(m)) {
      // ruwa-mcp never initiates requests, but answer correctly anyway so the
      // child never hangs waiting: Method Not Found.
      this.writeLine(
        JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } }),
      );
      return;
    }
    // Child notifications: nothing to do on this side.
  }

  private writeLine(line: string): void {
    const child = this.child;
    if (!child || child.exitCode !== null || child.stdin.destroyed) {
      throw new Error("upstream MCP server is not running");
    }
    child.stdin.write(`${line}\n`);
  }

  private failAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }
}
