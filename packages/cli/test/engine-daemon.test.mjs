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

async function child(socketPath, body) {
  return run(
    process.execPath,
    ["--input-type=module", "-e", script(body)],
    {
      cwd: packageRoot,
      env: { ...process.env, SHRIKE_ENGINE_SOCKET: socketPath },
      timeout: 30_000,
    },
  );
}

test("SHRIKE_ENGINE_SOCKET routes requests over a resident daemon socket", async () => {
  const directory = mkdtempSync(join(scratch, "shrike-engine-socket-"));
  const socketPath = join(directory, "engine.sock");
  const server = createServer((socket) => {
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
        const request = JSON.parse(line);
        socket.write(`${JSON.stringify({
          protocolVersion: "1.0",
          id: request.id,
          ok: true,
          result: { command: request.command, payload: request.payload },
        })}\n`);
      }
    });
  });
  await new Promise((done) => server.listen(socketPath, done));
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
