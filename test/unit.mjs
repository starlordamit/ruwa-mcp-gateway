#!/usr/bin/env node
/**
 * Unit tests for the gateway-native media tools and the child-process env
 * contract. No test framework: plain Node asserts, non-zero exit on failure.
 * Dummy values only. Run via `npm test` (after the build) or directly:
 *   node test/unit.mjs
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  GATEWAY_TOOL_DEFINITIONS,
  GATEWAY_TOOL_NAMES,
  decodeBase64Capped,
  handleGatewayToolCall,
  isGatewayToolName,
  maxRequestBodyBytes,
  mergeToolsList,
  mimeForFilename,
  resolveDownloadPath,
  sanitizeFilename,
} from "../dist/mediaTools.js";
import { ChildProxy } from "../dist/proxy.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

let passed = 0;
const failures = [];
function check(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed++;
      console.log(`  ok   ${name}`);
    })
    .catch((err) => {
      failures.push(name);
      console.log(`  FAIL ${name} — ${err.message}`);
    });
}
function section(title) {
  console.log(`\n== ${title} ==`);
}

const tmpRoot = mkdtempSync(path.join(tmpdir(), "ruwa-gw-unit-"));

async function main() {
  section("Tool definitions");
  await check("two gateway tools, gateway_ prefixed, unique names", () => {
    assert.equal(GATEWAY_TOOL_DEFINITIONS.length, 2);
    assert.equal(GATEWAY_TOOL_NAMES.size, 2);
    for (const def of GATEWAY_TOOL_DEFINITIONS) {
      assert.ok(def.name.startsWith("gateway_"), def.name);
      assert.ok(def.description.length > 20);
      assert.equal(def.inputSchema.type, "object");
      assert.ok(Array.isArray(def.inputSchema.required));
    }
  });
  await check("isGatewayToolName accepts only the two tools", () => {
    assert.equal(isGatewayToolName("gateway_send_media"), true);
    assert.equal(isGatewayToolName("gateway_download_file"), true);
    assert.equal(isGatewayToolName("send_media"), false);
    assert.equal(isGatewayToolName("gateway_nope"), false);
    assert.equal(isGatewayToolName(undefined), false);
  });
  await check("mergeToolsList appends gateway tools to a child list", () => {
    const child = [{ name: "list_sessions" }, { name: "send_text" }];
    const merged = mergeToolsList(child);
    assert.equal(merged.length, 4);
    assert.deepEqual(
      merged.map((t) => t.name),
      ["list_sessions", "send_text", "gateway_send_media", "gateway_download_file"],
    );
    assert.equal(child.length, 2, "child list is not mutated");
  });
  await check("mergeToolsList drops a gateway tool on name collision", () => {
    let collided = null;
    const child = [{ name: "gateway_send_media" }, { name: "list_sessions" }];
    const merged = mergeToolsList(child, (name) => {
      collided = name;
    });
    assert.equal(collided, "gateway_send_media");
    assert.equal(merged.length, 3);
    assert.equal(merged.filter((t) => t.name === "gateway_send_media").length, 1);
    assert.ok(merged.some((t) => t.name === "gateway_download_file"));
  });
  await check("mergeToolsList tolerates a non-array child result", () => {
    const merged = mergeToolsList(undefined);
    assert.equal(merged.length, 2);
  });

  section("Base64 + filename helpers");
  await check("maxRequestBodyBytes: 10MB floor, scales with the media cap", () => {
    assert.equal(maxRequestBodyBytes(1024), 10 * 1024 * 1024);
    const ten = 10 * 1024 * 1024;
    assert.equal(maxRequestBodyBytes(ten), Math.ceil((ten * 4) / 3) + 1024 * 1024);
    const twenty = 20 * 1024 * 1024;
    assert.equal(maxRequestBodyBytes(twenty), Math.ceil((twenty * 4) / 3) + 1024 * 1024);
    assert.ok(maxRequestBodyBytes(twenty) > 20 * 1024 * 1024, "admits a full-size media call");
  });
  await check("decodeBase64Capped round-trips valid input", () => {
    const buf = decodeBase64Capped(Buffer.from("hello").toString("base64"), 100, "content_base64");
    assert.equal(buf.toString("utf8"), "hello");
  });
  await check("decodeBase64Capped strips whitespace", () => {
    const b64 = Buffer.from("hello").toString("base64");
    const buf = decodeBase64Capped(`${b64.slice(0, 2)}\n${b64.slice(2)}`, 100, "content_base64");
    assert.equal(buf.toString("utf8"), "hello");
  });
  await check("decodeBase64Capped rejects bad alphabet, padding, empty, oversize", () => {
    for (const bad of ["!!!", "abc", "", "a==="]) {
      assert.throws(() => decodeBase64Capped(bad, 100, "content_base64"), /base64/);
    }
    assert.throws(() => decodeBase64Capped(42, 100, "content_base64"), /base64/);
    const big = Buffer.alloc(101, 0x61).toString("base64");
    assert.throws(() => decodeBase64Capped(big, 100, "content_base64"), /over the .* limit/);
  });
  await check("sanitizeFilename keeps good names, strips traversal", () => {
    assert.equal(sanitizeFilename("photo.png"), "photo.png");
    assert.equal(sanitizeFilename("../../etc/passwd"), "passwd");
    assert.equal(sanitizeFilename("my file (1).jpg"), "my_file_1_.jpg");
    assert.throws(() => sanitizeFilename("..."), /not usable/);
    assert.throws(() => sanitizeFilename(""), /not usable/);
    assert.throws(() => sanitizeFilename(7), /must be a string/);
  });
  await check("mimeForFilename maps common extensions", () => {
    assert.equal(mimeForFilename("a.png"), "image/png");
    assert.equal(mimeForFilename("a.JPG"), "image/jpeg");
    assert.equal(mimeForFilename("a.unknownext"), "application/octet-stream");
    assert.equal(mimeForFilename("noext"), "application/octet-stream");
  });

  section("Download path safety");
  const dlDir = path.join(tmpRoot, "dl");
  const { mkdirSync } = await import("node:fs");
  mkdirSync(dlDir, { recursive: true });
  const goodName = "ruwa-abc123DEF.bin";
  writeFileSync(path.join(dlDir, goodName), "payload");
  await check("resolveDownloadPath accepts a valid temp file", async () => {
    const { real, filename } = await resolveDownloadPath(dlDir, path.join(dlDir, goodName));
    assert.equal(filename, goodName);
    assert.equal(real, path.join(dlDir, goodName));
  });
  await check("resolveDownloadPath rejects traversal variants", async () => {
    const outside = path.join(tmpRoot, "outside.bin");
    writeFileSync(outside, "x");
    await assert.rejects(resolveDownloadPath(dlDir, "../outside.bin"), /outside|temp file/);
    await assert.rejects(
      resolveDownloadPath(dlDir, "%2e%2e%2foutside.bin"),
      /outside|temp file/,
    );
    await assert.rejects(resolveDownloadPath(dlDir, "..%2foutside.bin"), /outside|temp file/);
    await assert.rejects(resolveDownloadPath(dlDir, outside), /outside/);
  });
  await check("resolveDownloadPath rejects backslash, NUL, wrong pattern", async () => {
    await assert.rejects(resolveDownloadPath(dlDir, "..\\outside.bin"), /never valid/);
    await assert.rejects(resolveDownloadPath(dlDir, `a\0b`), /never valid/);
    writeFileSync(path.join(dlDir, "notes.txt"), "x");
    await assert.rejects(resolveDownloadPath(dlDir, path.join(dlDir, "notes.txt")), /temp file/);
    writeFileSync(path.join(dlDir, "ruwa-.bin"), "x");
    await assert.rejects(resolveDownloadPath(dlDir, path.join(dlDir, "ruwa-.bin")), /temp file/);
  });
  await check("resolveDownloadPath rejects symlinks escaping the root", async () => {
    const outside = path.join(tmpRoot, "secret.bin");
    writeFileSync(outside, "secret");
    const link = path.join(dlDir, "ruwa-link9.bin");
    symlinkSync(outside, link);
    await assert.rejects(resolveDownloadPath(dlDir, link), /outside/);
  });
  await check("resolveDownloadPath rejects missing files", async () => {
    await assert.rejects(
      resolveDownloadPath(dlDir, path.join(dlDir, "ruwa-nope1.bin")),
      /not found/,
    );
  });

  section("gateway_download_file handler (round-trip through temp files)");
  const dlCfg = {
    ruwaBaseUrl: "http://127.0.0.1:9",
    ruwaApiToken: "dummy",
    downloadDir: dlDir,
    maxMediaBytes: 1024,
    requestTimeoutMs: 5000,
  };
  await check("download returns base64 + metadata and removes the temp file", async () => {
    const name = "ruwa-roundtrip7.bin";
    const p = path.join(dlDir, name);
    writeFileSync(p, Buffer.from("download-bytes"));
    const result = await handleGatewayToolCall(dlCfg, "gateway_download_file", { path: p });
    assert.equal(result.isError, undefined);
    const data = JSON.parse(result.content[0].text);
    assert.equal(data.filename, name);
    assert.equal(data.bytes, 14);
    assert.equal(Buffer.from(data.content_base64, "base64").toString("utf8"), "download-bytes");
    assert.equal(existsSync(p), false, "temp file removed after read");
  });
  await check("download rejects oversize files without returning content", async () => {
    const name = "ruwa-bigfile1.bin";
    const p = path.join(dlDir, name);
    writeFileSync(p, Buffer.alloc(1025, 0x61));
    const result = await handleGatewayToolCall(dlCfg, "gateway_download_file", { path: p });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /over the .* limit/);
    assert.equal(existsSync(p), true, "oversize file is left in place");
  });
  await check("download rejects traversal at handler level", async () => {
    const result = await handleGatewayToolCall(dlCfg, "gateway_download_file", {
      path: "../../etc/passwd",
    });
    assert.equal(result.isError, true);
  });
  await check("unknown gateway tool name is a protocol-level error", async () => {
    await assert.rejects(
      handleGatewayToolCall(dlCfg, "gateway_nope", {}),
      /unknown gateway tool/,
    );
  });
  await check("non-object arguments become an isError result", async () => {
    const result = await handleGatewayToolCall(dlCfg, "gateway_download_file", "nope");
    assert.equal(result.isError, true);
  });

  section("gateway_send_media handler (stub fetch = fake ruwa API)");
  let lastRequest = null;
  const stubFetch = async (url, opts) => {
    // The stub receives the FormData object itself (real fetch serializes
    // it to multipart); read the entries the way the server would see them.
    const form = opts.body;
    const file = form.get("file");
    lastRequest = {
      url,
      opts,
      metadata: form.get("metadata"),
      fileName: file?.name,
      fileType: file?.type,
      fileText: file ? await file.text() : null,
    };
    return new Response(JSON.stringify({ id: "msg-1", timestamp: 1, status: "queued" }), {
      status: 202,
      headers: { "Content-Type": "application/json" },
    });
  };
  const sendCfg = {
    ruwaBaseUrl: "http://stub.test",
    ruwaApiToken: "dummy-token",
    downloadDir: dlDir,
    maxMediaBytes: 1024,
    requestTimeoutMs: 5000,
    fetchImpl: stubFetch,
  };
  await check("send posts multipart with bearer auth + metadata + bytes", async () => {
    const result = await handleGatewayToolCall(sendCfg, "gateway_send_media", {
      session_id: "sess-1",
      to: "1234567890",
      type: "image",
      content_base64: Buffer.from("fake-png-bytes").toString("base64"),
      mime: "image/png",
      filename: "pic.png",
      caption: "hi",
    });
    assert.equal(result.isError, undefined);
    const data = JSON.parse(result.content[0].text);
    assert.equal(data.status, "queued");
    assert.equal(data.id, "msg-1");
    assert.equal(
      lastRequest.url,
      "http://stub.test/v1/sessions/sess-1/messages/media/multipart",
    );
    assert.equal(lastRequest.opts.method, "POST");
    assert.equal(lastRequest.opts.headers.authorization, "Bearer dummy-token");
    // The multipart content-type + boundary is added by fetch itself, so
    // the stub (which bypasses fetch) cannot see it; the entries are the
    // real contract.
    const meta = JSON.parse(lastRequest.metadata);
    assert.equal(meta.to, "1234567890");
    assert.equal(meta.type, "image");
    assert.equal(meta.mime, "image/png");
    assert.equal(meta.filename, "pic.png");
    assert.equal(meta.caption, "hi");
    assert.equal(lastRequest.fileName, "pic.png");
    assert.equal(lastRequest.fileType, "image/png");
    assert.equal(lastRequest.fileText, "fake-png-bytes");
  });
  await check("send validates type, mime, base64, and size before any fetch", async () => {
    lastRequest = null;
    const badType = await handleGatewayToolCall(sendCfg, "gateway_send_media", {
      session_id: "s",
      to: "1",
      type: "teleport",
      content_base64: "aGk=",
      mime: "image/png",
    });
    assert.equal(badType.isError, true);
    const badMime = await handleGatewayToolCall(sendCfg, "gateway_send_media", {
      session_id: "s",
      to: "1",
      type: "image",
      content_base64: "aGk=",
      mime: "not-a-mime",
    });
    assert.equal(badMime.isError, true);
    const badB64 = await handleGatewayToolCall(sendCfg, "gateway_send_media", {
      session_id: "s",
      to: "1",
      type: "image",
      content_base64: "!!!",
      mime: "image/png",
    });
    assert.equal(badB64.isError, true);
    const tooBig = await handleGatewayToolCall(sendCfg, "gateway_send_media", {
      session_id: "s",
      to: "1",
      type: "image",
      content_base64: Buffer.alloc(1025, 0x61).toString("base64"),
      mime: "image/png",
    });
    assert.equal(tooBig.isError, true);
    assert.match(tooBig.content[0].text, /over the .* limit/);
    assert.equal(lastRequest, null, "no fetch on validation failure");
  });
  await check("send surfaces a ruwa API error as isError", async () => {
    const errCfg = {
      ...sendCfg,
      fetchImpl: async () =>
        new Response("session not found", { status: 404, headers: { "Content-Type": "text/plain" } }),
    };
    const result = await handleGatewayToolCall(errCfg, "gateway_send_media", {
      session_id: "nope",
      to: "1",
      type: "image",
      content_base64: "aGk=",
      mime: "image/png",
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /HTTP 404/);
  });

  section("Child process environment (model-cache dir reaches ruwa-mcp)");
  await check("ChildProxy passes process env (incl. RUWA_MODEL_CACHE_DIR) to the child", async () => {
    // Stub child: answers `initialize` with the env values it was spawned with.
    const stubEntry = path.join(tmpRoot, "stub-child.mjs");
    writeFileSync(
      stubEntry,
      [
        "import * as readline from 'node:readline';",
        "const rl = readline.createInterface({ input: process.stdin });",
        "rl.on('line', (line) => {",
        "  let msg; try { msg = JSON.parse(line); } catch { return; }",
        "  if (msg.method === 'initialize') {",
        "    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {",
        "      protocolVersion: '2024-11-05', capabilities: {},",
        "      serverInfo: { name: 'stub', version: '0' },",
        "      env: { modelCacheDir: process.env.RUWA_MODEL_CACHE_DIR ?? null,",
        "             baseUrl: process.env.RUWA_BASE_URL ?? null } } }) + '\\n');",
        "  }",
        "});",
        "",
      ].join("\n"),
    );
    const prevCache = process.env.RUWA_MODEL_CACHE_DIR;
    const prevBase = process.env.RUWA_BASE_URL;
    process.env.RUWA_MODEL_CACHE_DIR = "/app/ruwa-models";
    process.env.RUWA_BASE_URL = "http://stub-from-test:1234";
    const proxy = new ChildProxy({
      entry: stubEntry,
      ruwaBaseUrl: "http://stub-from-test:1234",
      ruwaApiToken: "dummy",
      timeoutMs: 5000,
      onLog: () => {},
    });
    try {
      await proxy.start();
      const response = await proxy.forward({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      });
      const env = response.result.env;
      assert.equal(env.modelCacheDir, "/app/ruwa-models");
      assert.equal(env.baseUrl, "http://stub-from-test:1234");
    } finally {
      await proxy.stop();
      if (prevCache === undefined) delete process.env.RUWA_MODEL_CACHE_DIR;
      else process.env.RUWA_MODEL_CACHE_DIR = prevCache;
      if (prevBase === undefined) delete process.env.RUWA_BASE_URL;
      else process.env.RUWA_BASE_URL = prevBase;
    }
  });

  console.log(
    `\nUNIT RESULT: ${passed} passed, ${failures.length} failed${failures.length ? ` — ${failures.join("; ")}` : ""}`,
  );
  return failures.length === 0;
}

let ok = false;
try {
  ok = await main();
} catch (e) {
  console.log(`\nUNIT ABORTED: ${e?.message ?? e}`);
} finally {
  try {
    rmSync(tmpRoot, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
  // Keep the unused import referenced so linters do not flag it; harmless.
  void spawn;
  void HERE;
}
process.exit(ok ? 0 : 1);
