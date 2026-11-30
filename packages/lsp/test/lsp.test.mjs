import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { pathToFileURL } from "node:url";

import {
  candidatesAt,
  candidatesToDiagnostics,
  encodeMessage,
  MessageReader,
  startLspServer,
} from "../src/index.ts";

const scanResult = {
  snapshot: {
    symbols: [
      { key: "src/a.ts#dead", span: { line: 2, endLine: 2 } },
      { key: "src/a.ts#secret", span: { line: 2, endLine: 2 } },
    ],
  },
  cleanup: {
    candidates: [{
      id: "cand:0123456789abcdef",
      kind: "unused-export",
      subject: "src/a.ts#dead",
      confidence: "proven",
      action: "delete-symbol",
      evidence: [{ kind: "reachability", status: "supports", detail: "no witness" }],
      gaps: [],
      impact: { lines: 1 },
    }, {
      id: "cand:fedcba9876543210",
      kind: "unused-member",
      subject: "src/a.ts#secret",
      confidence: "blocked",
      action: "remove-member",
      evidence: [],
      gaps: [{ kind: "dynamic-access", reason: "computed access" }],
      impact: { lines: 1 },
    }],
  },
};

test("Content-Length framing handles split and batched messages", () => {
  const reader = new MessageReader();
  const one = encodeMessage({ jsonrpc: "2.0", id: 1, method: "initialize" });
  const two = encodeMessage({ jsonrpc: "2.0", id: 2, method: "shutdown" });
  assert.deepEqual(reader.push(one.subarray(0, 5)), []);
  assert.deepEqual(reader.push(Buffer.concat([one.subarray(5), two])).map((message) => message.id), [1, 2]);
});

test("candidates become diagnostics with stable ranges and data", () => {
  const files = candidatesToDiagnostics(scanResult);
  assert.equal(files.length, 1);
  assert.equal(files[0].file, "src/a.ts");
  assert.equal(files[0].diagnostics.length, 2);
  assert.deepEqual(files[0].diagnostics[0].range, {
    start: { line: 1, character: 0 },
    end: { line: 1, character: 0 },
  });
  assert.equal(files[0].diagnostics[0].severity, 2);
  assert.equal(files[0].diagnostics[0].data.candidate, "cand:0123456789abcdef");
  assert.deepEqual(candidatesAt(scanResult, "src/a.ts", 1, 1).map((candidate) => candidate.id), [
    "cand:0123456789abcdef",
    "cand:fedcba9876543210",
  ]);
});

test("server publishes diagnostics, hovers, and offers verified removal", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "shrike-lsp-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fake = join(root, "fake-scan.mjs");
  writeFileSync(fake, `console.log(${JSON.stringify(JSON.stringify(scanResult))});\n`);
  const input = new PassThrough();
  const output = new PassThrough();
  const reader = new MessageReader();
  const messages = [];
  output.on("data", (chunk) => {
    messages.push(...reader.push(Buffer.from(chunk)));
  });
  const server = startLspServer({ root, cli: fake, input, output, debounceMs: 1 });
  t.after(() => server.close());

  async function waitFor(predicate, label) {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const found = messages.find(predicate);
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail(`timed out waiting for ${label}`);
  }

  input.write(encodeMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
  const initialized = await waitFor((message) => message.id === 1, "initialize");
  assert.equal(initialized.result.capabilities.textDocumentSync, 1);

  input.write(encodeMessage({ jsonrpc: "2.0", method: "initialized", params: {} }));
  const published = await waitFor((message) => message.method === "textDocument/publishDiagnostics", "diagnostics");
  assert.equal(published.params.uri, pathToFileURL(join(root, "src/a.ts")).href);
  assert.equal(published.params.diagnostics.length, 2);

  input.write(encodeMessage({
    jsonrpc: "2.0",
    id: 2,
    method: "textDocument/codeAction",
    params: {
      textDocument: { uri: pathToFileURL(join(root, "src/a.ts")).href },
      range: { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } },
    },
  }));
  const actions = await waitFor((message) => message.id === 2, "code actions");
  assert.equal(actions.result.length, 3);
  assert.ok(actions.result.some((action) => action.command.command === "shrike.clean"));
  assert.ok(actions.result.some((action) => action.command.command === "shrike.explain"));

  input.write(encodeMessage({
    jsonrpc: "2.0",
    id: 3,
    method: "textDocument/hover",
    params: {
      textDocument: { uri: pathToFileURL(join(root, "src/a.ts")).href },
      position: { line: 1, character: 0 },
    },
  }));
  const hover = await waitFor((message) => message.id === 3, "hover");
  assert.match(hover.result.contents.value, /unused-export/);
  assert.match(hover.result.contents.value, /shrike explain cand:0123456789abcdef/);

  input.write(encodeMessage({ jsonrpc: "2.0", id: 4, method: "shutdown" }));
  await waitFor((message) => message.id === 4, "shutdown");
  input.write(encodeMessage({ jsonrpc: "2.0", method: "exit" }));
  await server.done;
});

test("a warm engine serves every refresh in one process", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "shrike-lsp-engine-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const starts = join(root, "starts.log");
  const engine = join(root, "fake-engine.mjs");
  writeFileSync(engine, `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(starts)}, "start\\n");
const scan = ${JSON.stringify(scanResult)};
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  for (;;) {
    const newline = buffer.indexOf("\\n");
    if (newline < 0) break;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line.length === 0) continue;
    const request = JSON.parse(line);
    const result = request.command === "scan"
      ? { snapshot: { symbols: scan.snapshot.symbols } }
      : { candidates: scan.cleanup.candidates };
    process.stdout.write(JSON.stringify({
      protocolVersion: "1.0",
      id: request.id,
      ok: true,
      result,
    }) + "\\n");
  }
});
`);
  chmodSync(engine, 0o755);
  const input = new PassThrough();
  const output = new PassThrough();
  const reader = new MessageReader();
  const messages = [];
  output.on("data", (chunk) => {
    messages.push(...reader.push(Buffer.from(chunk)));
  });
  const server = startLspServer({ root, engine, input, output, debounceMs: 1 });
  t.after(() => server.close());

  async function waitFor(count) {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const published = messages.filter((message) => message.method === "textDocument/publishDiagnostics");
      if (published.length >= count) return published.at(-1);
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail(`timed out waiting for ${count} diagnostic publishes`);
  }

  input.write(encodeMessage({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
  input.write(encodeMessage({ jsonrpc: "2.0", method: "initialized", params: {} }));
  const first = await waitFor(1);
  assert.equal(first.params.diagnostics.length, 2);

  input.write(encodeMessage({
    jsonrpc: "2.0",
    method: "textDocument/didChange",
    params: { textDocument: { uri: pathToFileURL(join(root, "src/a.ts")).href, version: 2 } },
  }));
  await waitFor(2);
  assert.equal(readFileSync(starts, "utf8").trim().split("\n").length, 1);
  server.close();
});
