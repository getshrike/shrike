import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const engineUrl = new URL("../src/engine.ts", import.meta.url).href;
const scratch = process.env.SHRIKE_BENCH_SCRATCH ?? tmpdir();

function script(body) {
  return `import { requestEngine } from ${JSON.stringify(engineUrl)};\n${body}`;
}

async function child(socketPath, body, timeout = 30_000) {
  return run(
    process.execPath,
    ["--input-type=module", "-e", script(body)],
    {
      cwd: packageRoot,
      env: { ...process.env, SHRIKE_ENGINE_SOCKET: socketPath },
      timeout,
    },
  );
}

async function serve(socketPath, respond) {
  const server = createServer((socket) => {
    // The client can close after reading its final response while a split
    // write is still in flight. That is a cleanup race in this harness, not a
    // protocol failure: the child asserts the bytes it actually received.
    socket.on("error", () => {});
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buffer += chunk;
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline < 0) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        respond(JSON.parse(line), socket);
      }
    });
  });
  await new Promise((done) => server.listen(socketPath, done));
  return server;
}

test("SHRIKE_ENGINE_SOCKET routes requests over a resident daemon socket", async () => {
  const directory = mkdtempSync(join(scratch, "shrike-engine-socket-"));
  const socketPath = join(directory, "engine.sock");
  const server = await serve(socketPath, (request, socket) => {
    socket.write(`${JSON.stringify({
      protocolVersion: "1.0",
      id: request.id,
      ok: true,
      result: { command: request.command, payload: request.payload },
    })}\n`);
  });
  try {
    const { stdout, stderr } = await child(
      socketPath,
      'const first = await requestEngine("ping", { n: 1 });\n' +
        'const second = await requestEngine("ping", { n: 2 });\n' +
        'console.log(JSON.stringify({ first, second }));\n',
    );
    assert.equal(stderr.trim(), "");
    assert.deepEqual(JSON.parse(stdout), {
      first: { command: "ping", payload: { n: 1 } },
      second: { command: "ping", payload: { n: 2 } },
    });
  } finally {
    await new Promise((done) => server.close(done));
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a large daemon response is buffered once, not per chunk", async () => {
  const directory = mkdtempSync(join(scratch, "shrike-engine-large-"));
  const socketPath = join(directory, "engine.sock");
  const body = "x".repeat(20 * 1024 * 1024);
  const server = await serve(socketPath, (request, socket) => {
    socket.write(`${JSON.stringify({
      protocolVersion: "1.0",
      id: request.id,
      ok: true,
      result: { body },
    })}\n`);
  });
  try {
    const started = performance.now();
    const { stdout, stderr } = await child(
      socketPath,
      'const result = await requestEngine("analyze", {});\n' +
        "console.log(result.body.length);\n",
    );
    const elapsed = performance.now() - started;
    assert.equal(stderr.trim(), "");
    assert.equal(stdout.trim(), String(body.length));
    assert.ok(
      elapsed < 5_000,
      `a ${body.length}-byte response took ${Math.round(elapsed)}ms; the client is copying the buffer quadratically`,
    );
  } finally {
    await new Promise((done) => server.close(done));
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a daemon response survives every byte split", async () => {
  const directory = mkdtempSync(join(scratch, "shrike-engine-splits-"));
  const socketPath = join(directory, "engine.sock");
  const body = `${"chunk-".repeat(12)}✓`;
  const server = await serve(socketPath, (request, socket) => {
    const line = Buffer.from(
      `${JSON.stringify({
        protocolVersion: "1.0",
        id: request.id,
        ok: true,
        result: { body, split: request.payload.split },
      })}\n`,
    );
    socket.write(line.subarray(0, request.payload.split));
    socket.write(line.subarray(request.payload.split));
  });
  try {
    // Upper bound for any real envelope: the widest plausible request id and
    // split value make the actual line shorter, so every real byte boundary
    // falls inside the attempted range and the server's subarray clamps the
    // surplus positions to the complete line.
    const total = Buffer.byteLength(
      `${JSON.stringify({
        protocolVersion: "1.0",
        id: "req_2147483647_1000000",
        ok: true,
        result: { body, split: 1000000 },
      })}\n`,
    );
    const { stdout, stderr } = await child(
      socketPath,
      `const positions = ${JSON.stringify(Array.from({ length: total + 1 }, (_, index) => index))};\n` +
        `const body = ${JSON.stringify(body)};\n` +
        "for (const split of positions) {\n" +
        '  const result = await requestEngine("analyze", { split });\n' +
        "  if (result.body !== body || result.split !== split) {\n" +
        '    throw new Error(`split ${split} did not preserve the response`);\n' +
        "  }\n" +
        "}\n" +
        "console.log(positions.length);\n",
      60_000,
    );
    assert.equal(stderr.trim(), "");
    assert.equal(stdout.trim(), String(total + 1));
  } finally {
    await new Promise((done) => server.close(done));
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a missing daemon socket fails closed with a start hint", async () => {
  const directory = mkdtempSync(join(scratch, "shrike-engine-missing-"));
  const socketPath = join(directory, "missing.sock");
  try {
    await assert.rejects(
      child(socketPath, 'await requestEngine("ping", {});\n'),
      (error) => {
        assert.notEqual(error.code, 0);
        assert.match(String(error.stderr), /start shrike-engine daemon --socket/);
        return true;
      },
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
