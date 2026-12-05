#!/usr/bin/env node
/**
 * Resident-daemon benchmark: repeated warm delta over one Unix socket.
 *
 * The process-per-request engine benchmark pays startup, snapshot lookup, and
 * JSON parsing on every call. A resident daemon keeps the engine warm and
 * serves the same protocol on a Unix socket. This script measures the median
 * round trip for repeated delta requests and compares it with the recorded
 * process-per-request delta median in benchmarks/results/engine.json.
 *
 * The target is 100x. Exit 1 when the report misses the target, the planted
 * delta symbol is absent, or two calls do not return identical JSON.
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";

import { generate } from "./lib/generate.mjs";
import { ROOT } from "./lib/tools.mjs";

const argv = process.argv.slice(2);
function flag(name, fallback) {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 ? argv[index + 1] : fallback;
}
const files = Number(flag("files", "10000"));
const seed = Number(flag("seed", "42"));
const runs = Number(flag("runs", "30"));
const target = Number(flag("target", "100"));
const out = flag("out", null);
const scratch = process.env.SHRIKE_BENCH_SCRATCH
  ?? (existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir());
const engine = process.env.SHRIKE_ENGINE
  ?? [join(ROOT, "target", "release", "shrike-engine"), join(ROOT, "target", "debug", "shrike-engine")]
    .find((path) => existsSync(path));
if (!engine || !existsSync(engine)) {
  console.error("SKIP: build shrike-engine first (cargo build --release -p shrike-engine)");
  process.exit(4);
}

function baselineDeltaMs() {
  const path = join(ROOT, "benchmarks", "results", "engine.json");
  if (!existsSync(path)) return 362.5;
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    const median = data?.delta?.median;
    return typeof median === "number" ? median * 1000 : 362.5;
  } catch {
    return 362.5;
  }
}

function connect(socketPath) {
  return new Promise((done, reject) => {
    const socket = createConnection(socketPath);
    socket.once("connect", () => done(socket));
    socket.once("error", reject);
  });
}

async function waitForSocket(socketPath, daemon) {
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (daemon.exitCode !== null) throw new Error(`daemon exited ${daemon.exitCode}`);
    if (existsSync(socketPath)) {
      try {
        const probe = await connect(socketPath);
        probe.destroy();
        return;
      } catch {
        // The file exists but the listener is not ready yet.
      }
    }
    await new Promise((done) => setTimeout(done, 10));
  }
  throw new Error("daemon socket did not become ready");
}

function client(socket) {
  let buffer = "";
  let sequence = 0;
  const pending = new Map();
  socket.setEncoding("utf8");
  socket.on("data", (chunk) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline < 0) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (!line.trim()) continue;
      let response;
      try {
        response = JSON.parse(line);
      } catch (error) {
        for (const entry of pending.values()) entry.reject(error);
        pending.clear();
        return;
      }
      const entry = pending.get(response.id);
      if (!entry) continue;
      pending.delete(response.id);
      entry.resolve(response);
    }
  });
  socket.on("close", () => {
    for (const entry of pending.values()) entry.reject(new Error("daemon connection closed"));
    pending.clear();
  });
  socket.on("error", (error) => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  });
  return {
    call(command, payload) {
      const id = `req_${sequence++}`;
      return new Promise((done, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`timeout waiting for ${id}`));
        }, 120_000);
        pending.set(id, {
          resolve: (response) => {
            clearTimeout(timer);
            if (!response.ok) reject(new Error(JSON.stringify(response.error)));
            else done(response.result);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        socket.write(`${JSON.stringify({ protocolVersion: "1.0", id, command, payload })}\n`);
      });
    },
    close() {
      socket.end();
    },
  };
}

const root = mkdtempSync(join(scratch, "shrike-daemon-bench-"));
const repo = join(root, "repo");
const cache = join(repo, ".shrike", "cache");
const socketPath = join(root, "engine.sock");
let daemon;
let connection;
let original;
let editPath;
const started = performance.now();
try {
  generate({ out: repo, seed, files });
  const truth = JSON.parse(readFileSync(join(repo, "truth.json"), "utf8"));
  editPath = join(repo, truth.delta.edit);
  original = readFileSync(editPath, "utf8");

  daemon = spawn(engine, ["daemon", "--socket", socketPath], {
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  daemon.stderr.setEncoding("utf8");
  daemon.stderr.on("data", (chunk) => { stderr += chunk; });
  daemon.once("exit", (code) => {
    if (code !== null && code !== 0) {
      console.error(`daemon exited ${code}: ${stderr.slice(0, 500)}`);
    }
  });
  await waitForSocket(socketPath, daemon);
  connection = client(await connect(socketPath));

  const base = await connection.call("analyze", { root: repo, config: {}, cacheDir: cache });
  writeFileSync(editPath, original.split("\n").filter((line) => !line.includes("Dashboard")).join("\n"));
  const head = await connection.call("analyze", { root: repo, config: {}, cacheDir: cache });
  writeFileSync(editPath, original);
  original = null;
  if (!base.snapshotKey || !head.snapshotKey) throw new Error("analyze did not return snapshot keys");

  const payload = {
    baseRef: "engine-base",
    baseCommit: "engine-base",
    headCommit: "engine-head",
    dirty: false,
    baseSnapshotKey: { cacheDir: cache, key: base.snapshotKey },
    headSnapshotKey: { cacheDir: cache, key: head.snapshotKey },
  };

  const firstStart = performance.now();
  const first = await connection.call("delta", payload);
  const firstMs = performance.now() - firstStart;
  const second = await connection.call("delta", payload);
  const identical = JSON.stringify(first) === JSON.stringify(second);

  const samples = [];
  for (let index = 0; index < runs; index += 1) {
    const start = performance.now();
    await connection.call("delta", payload);
    samples.push(performance.now() - start);
  }
  const pings = [];
  for (let index = 0; index < runs; index += 1) {
    const start = performance.now();
    await connection.call("ping", {});
    pings.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  pings.sort((a, b) => a - b);
  const median = (values) => values[Math.floor(values.length / 2)];
  const round = (value) => Math.round(value * 1000) / 1000;
  const baselineMs = baselineDeltaMs();
  const deltaMedianMs = median(samples);
  const hit = (first.newlyDead ?? []).some((item) => item.symbol === truth.delta.symbol);
  const report = {
    engine,
    files,
    runs,
    baselineMs: round(baselineMs),
    firstDeltaMs: round(firstMs),
    deltaMedianMs: round(deltaMedianMs),
    deltaMinMs: round(samples[0]),
    deltaP95Ms: round(samples[Math.floor(samples.length * 0.95)]),
    pingMedianMs: round(median(pings)),
    speedup: round(baselineMs / deltaMedianMs),
    target,
    hit,
    identical,
    elapsedMs: Math.round(performance.now() - started),
  };
  const text = `${JSON.stringify(report, null, 2)}\n`;
  process.stdout.write(text);
  if (out) {
    mkdirSync(resolve(out, ".."), { recursive: true });
    writeFileSync(resolve(out), text);
  }
  if (!hit || !identical || report.speedup < target) process.exitCode = 1;
} finally {
  connection?.close();
  if (original !== null && original !== undefined && editPath) writeFileSync(editPath, original);
  if (daemon && daemon.exitCode === null) {
    daemon.kill("SIGTERM");
    await new Promise((done) => {
      const timer = setTimeout(() => {
        daemon.kill("SIGKILL");
        done();
      }, 2000);
      daemon.once("exit", () => {
        clearTimeout(timer);
        done();
      });
    });
  }
  rmSync(root, { recursive: true, force: true });
}
