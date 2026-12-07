import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { EngineUnavailableError } from "./errors.ts";
import { logTiming } from "./timing.ts";

export interface EngineRequest {
  protocolVersion: "1.0";
  id: string;
  command: string;
  payload: unknown;
}

export interface EngineError {
  code: string;
  message: string;
  details?: string;
}

export type EngineResponse =
  | { protocolVersion: "1.0"; id: string; ok: true; result: unknown }
  | { protocolVersion: "1.0"; id: string; ok: false; error: EngineError };

function executable(name: string): string {
  return process.platform === "win32" ? `${name}.exe` : name;
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export const PLATFORM_PACKAGES: Record<string, string> = {
  "linux-x64": "getshrike-linux-x64",
  "linux-arm64": "getshrike-linux-arm64",
  "darwin-x64": "getshrike-darwin-x64",
  "darwin-arm64": "getshrike-darwin-arm64",
  "win32-x64": "getshrike-windows-x64",
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Verify a SHA-256 sidecar before executing an engine.
 *
 * Repo builds and `SHRIKE_ENGINE` overrides only need a sidecar when one is
 * present. Packaged platform binaries require one: a missing or malformed
 * checksum is a broken install, not a reason to run an unverified binary.
 */
function verifyChecksum(binary: string, required: boolean): void {
  const sidecar = `${binary}.sha256`;
  if (!existsSync(sidecar)) {
    if (required) {
      throw new EngineUnavailableError(
        `engine checksum sidecar is missing: ${sidecar}. Reinstall getshrike.`,
      );
    }
    return;
  }
  let expected: string;
  try {
    expected = (readFileSync(sidecar, "utf8").trim().split(/\s+/)[0] ?? "").toLowerCase();
  } catch (error) {
    throw new EngineUnavailableError(
      `could not read engine checksum ${sidecar}: ${errorMessage(error)}`,
    );
  }
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    throw new EngineUnavailableError(`engine checksum file is malformed: ${sidecar}`);
  }
  let actual: string;
  try {
    actual = createHash("sha256").update(readFileSync(binary)).digest("hex");
  } catch (error) {
    throw new EngineUnavailableError(
      `could not read engine binary ${binary}: ${errorMessage(error)}`,
    );
  }
  if (actual !== expected) {
    throw new EngineUnavailableError(
      `engine checksum mismatch for ${binary}: expected ${expected}, got ${actual}. Reinstall getshrike.`,
    );
  }
}

/** Resolve the platform package installed by npm, if the host has one. */
function platformPackageEngine(): { binary: string } | { error: string } {
  const key = `${process.platform}-${process.arch}`;
  const name = PLATFORM_PACKAGES[key];
  if (!name) {
    return {
      error: `unsupported platform ${key}; supported: ${Object.keys(PLATFORM_PACKAGES).join(", ")}`,
    };
  }
  let manifest: string;
  try {
    manifest = createRequire(import.meta.url).resolve(`${name}/package.json`);
  } catch {
    return { error: `optional package ${name} is not installed` };
  }
  const binary = join(dirname(manifest), "bin", executable("shrike-engine"));
  if (!isExecutable(binary)) {
    return { error: `optional package ${name} is installed but ${binary} is missing or not executable` };
  }
  // A packaged binary is verified before every run. A mismatch is a hard
  // failure; it is never downgraded to a PATH fallback.
  verifyChecksum(binary, true);
  return { binary };
}

/**
 * Locate the native engine. Fails closed with exit code 4 when absent.
 *
 * Order: `SHRIKE_ENGINE`, a repository `target/{release,debug}` build, the
 * installed platform package, then `PATH`.
 */
export function findEngine(): string {
  const problems: string[] = [];
  const configured = process.env.SHRIKE_ENGINE;
  if (configured) {
    if (isExecutable(configured)) {
      verifyChecksum(configured, false);
      return configured;
    }
    problems.push(`SHRIKE_ENGINE is set to ${configured}, but it is not executable`);
  }
  let current = resolve(process.cwd());
  for (;;) {
    for (const profile of ["release", "debug"]) {
      const candidate = join(current, "target", profile, executable("shrike-engine"));
      if (isExecutable(candidate)) {
        verifyChecksum(candidate, false);
        return candidate;
      }
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const packaged = platformPackageEngine();
  if ("binary" in packaged) return packaged.binary;
  problems.push(packaged.error);
  for (const directory of (process.env.PATH ?? "").split(process.platform === "win32" ? ";" : ":")) {
    if (!directory) continue;
    const candidate = join(directory, executable("shrike-engine"));
    if (isExecutable(candidate)) {
      verifyChecksum(candidate, false);
      return candidate;
    }
  }
  throw new EngineUnavailableError(
    "shrike-engine was not found. Install getshrike with npm (npm install -D getshrike), " +
      "set SHRIKE_ENGINE, or run `cargo build -p shrike-engine`." +
      (problems.length > 0 ? ` Details: ${problems.join("; ")}.` : ""),
  );
}

let counter = 0;

interface EngineRun {
  id: string;
  stdout: Buffer;
  stderr: string;
  exitCode: number | null;
}

interface PendingRequest {
  id: string;
  command: string;
  line: string;
  started: number;
  resolve: (run: EngineRun) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

function engineTimeout(): number {
  const configured = Number(process.env.SHRIKE_ENGINE_TIMEOUT_MS ?? 60_000);
  return Number.isFinite(configured) && configured > 0 ? configured : 60_000;
}

function unref(stream: unknown): void {
  if (typeof stream !== "object" || stream === null || !("unref" in stream)) return;
  const candidate = stream as { unref?: unknown };
  if (typeof candidate.unref === "function") candidate.unref();
}

/**
 * One long-lived engine process shared by every command in the CLI process.
 *
 * The engine already speaks newline-delimited JSON in a loop, so a report that
 * analyzes a base and head, then asks for a delta, guard, and cleanup pays the
 * process start once instead of once per request. Requests are serialized: the
 * protocol has no multiplexing, and serializing keeps responses ordered even
 * when an engine is replaced after a crash.
 *
 * The child and its pipes are unref'd so an idle session never keeps the host
 * process alive. A parent exit closes stdin, which the engine treats as EOF.
 */
class EngineClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private stdoutChunks: Buffer[] = [];
  private stdoutBytes = 0;
  private stderr = "";
  private active: PendingRequest | null = null;
  private readonly queue: PendingRequest[] = [];

  request(command: string, payload: unknown): Promise<EngineRun> {
    counter += 1;
    const id = `req_${process.pid}_${counter}`;
    const line = JSON.stringify({
      protocolVersion: "1.0",
      id,
      command,
      payload,
    } satisfies EngineRequest);
    return new Promise<EngineRun>((resolve, reject) => {
      this.queue.push({
        id,
        command,
        line,
        started: performance.now(),
        resolve,
        reject,
        timer: null,
      });
      this.pump();
    });
  }

  /** Stop the shared child. Tests use this; CLI processes rely on stdin EOF. */
  close(): void {
    const active = this.active;
    this.active = null;
    if (active !== null) {
      if (active.timer !== null) clearTimeout(active.timer);
      active.reject(new EngineUnavailableError("engine session closed"));
    }
    for (const pending of this.queue.splice(0)) {
      pending.reject(new EngineUnavailableError("engine session closed"));
    }
    const child = this.child;
    this.child = null;
    this.stdoutChunks = [];
    this.stdoutBytes = 0;
    child?.stdin.end();
    child?.kill("SIGTERM");
  }

  private pump(): void {
    if (this.active !== null || this.queue.length === 0) return;
    const pending = this.queue.shift() as PendingRequest;
    this.active = pending;
    try {
      this.ensureChild();
    } catch (error) {
      this.active = null;
      pending.reject(error instanceof Error ? error : new Error(String(error)));
      this.pump();
      return;
    }
    const timeoutMs = engineTimeout();
    pending.timer = setTimeout(() => {
      if (this.active !== pending) return;
      this.active = null;
      const child = this.child;
      this.child = null;
      child?.kill("SIGKILL");
      pending.reject(new EngineUnavailableError(`engine timed out after ${timeoutMs}ms`));
      this.pump();
    }, timeoutMs);
    // The timer is deliberately ref'd: it keeps the host alive until the
    // response arrives even though the child and its pipes are unref'd.
    this.child?.stdin.write(`${pending.line}\n`);
  }

  private ensureChild(): void {
    if (this.child !== null) return;
    const binary = findEngine();
    // `serve` names the persistent NDJSON loop explicitly. An engine that
    // predates the argument still loops without it; the flag documents intent
    // and keeps one-shot callers working.
    const child = spawn(binary, ["serve"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.child = child;
    this.stdoutChunks = [];
    this.stdoutBytes = 0;
    this.stderr = "";
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: Buffer) => this.onData(chunk));
    child.stderr.on("data", (chunk: string) => {
      // Diagnostics are bounded: a noisy engine must not grow host memory.
      this.stderr = (this.stderr + chunk).slice(-16_384);
    });
    child.on("error", (error) => this.onClose(child, null, error));
    child.on("close", (code) => this.onClose(child, code));
    child.stdin.on("error", (error) => this.onClose(child, null, error));
    child.unref();
    unref(child.stdin);
    unref(child.stdout);
    unref(child.stderr);
  }

  private onData(chunk: Buffer): void {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(0x0a, offset);
      if (newline < 0) {
        const tail = offset === 0 ? chunk : chunk.subarray(offset);
        this.stdoutChunks.push(tail);
        this.stdoutBytes += tail.length;
        break;
      }
      const slice = chunk.subarray(offset, newline);
      offset = newline + 1;
      let line: Buffer;
      if (this.stdoutChunks.length === 0) {
        const trimmed = trimLineBuffer(slice);
        if (trimmed.length === 0) continue;
        line = Buffer.from(trimmed);
      } else {
        if (slice.length > 0) {
          this.stdoutChunks.push(slice);
          this.stdoutBytes += slice.length;
        }
        const combined = Buffer.concat(this.stdoutChunks, this.stdoutBytes);
        this.stdoutChunks = [];
        this.stdoutBytes = 0;
        line = trimLineBuffer(combined);
        if (line.length === 0) continue;
      }
      const pending = this.active;
      if (pending === null) continue;
      this.active = null;
      if (pending.timer !== null) clearTimeout(pending.timer);
      logTiming(`engine_${pending.command}_roundtrip`, pending.started);
      pending.resolve({
        id: pending.id,
        stdout: line,
        stderr: this.stderr,
        exitCode: this.child?.exitCode ?? null,
      });
      // Let a one-shot engine's close event run before the next request. The
      // real engine stays alive and serves the queue from this timer.
      setImmediate(() => this.pump());
    }
  }

  private onClose(child: ChildProcessWithoutNullStreams, code: number | null, error?: Error): void {
    if (this.child !== child) return;
    this.child = null;
    const active = this.active;
    this.active = null;
    if (active !== null) {
      if (active.timer !== null) clearTimeout(active.timer);
      const detail = error?.message ??
        (code === null
          ? "engine produced no response before closing"
          : `engine produced no response (exited ${code})`);
      active.reject(
        new EngineUnavailableError(
          `${detail}${this.stderr.trim() ? `: ${this.stderr.trim()}` : ""}`,
        ),
      );
    }
    setImmediate(() => this.pump());
  }
}

/**
 * Client for a resident `shrike-engine daemon` over a Unix socket.
 *
 * The protocol is the same newline-delimited JSON as `serve`. A socket removes
 * process startup, snapshot lookup, and sidecar decoding from repeated CLI
 * invocations. The socket is unref'd so an idle CLI does not keep the host
 * alive; a connection failure fails the request closed and the next request
 * reconnects.
 */
class SocketEngineClient {
  private socket: Socket | null = null;
  private chunks: Buffer[] = [];
  private bytes = 0;
  private active: PendingRequest | null = null;
  private readonly queue: PendingRequest[] = [];
  private readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  request(command: string, payload: unknown): Promise<EngineRun> {
    counter += 1;
    const id = `req_${process.pid}_${counter}`;
    const line = JSON.stringify({
      protocolVersion: "1.0",
      id,
      command,
      payload,
    } satisfies EngineRequest);
    return new Promise<EngineRun>((resolve, reject) => {
      this.queue.push({
        id,
        command,
        line,
        started: performance.now(),
        resolve,
        reject,
        timer: null,
      });
      this.pump();
    });
  }

  close(): void {
    this.rejectActive(new EngineUnavailableError("engine session closed"));
    for (const pending of this.queue.splice(0)) {
      pending.reject(new EngineUnavailableError("engine session closed"));
    }
    const socket = this.socket;
    this.socket = null;
    this.resetBuffer();
    socket?.destroy();
  }

  private resetBuffer(): void {
    this.chunks = [];
    this.bytes = 0;
  }

  private rejectActive(error: Error): void {
    const active = this.active;
    this.active = null;
    if (active === null) return;
    if (active.timer !== null) clearTimeout(active.timer);
    active.reject(error);
  }

  private pump(): void {
    if (this.active !== null || this.queue.length === 0) return;
    const pending = this.queue.shift() as PendingRequest;
    this.active = pending;
    try {
      this.ensureSocket();
    } catch (error) {
      this.active = null;
      pending.reject(error instanceof Error ? error : new Error(String(error)));
      this.pump();
      return;
    }
    const timeoutMs = engineTimeout();
    pending.timer = setTimeout(() => {
      if (this.active !== pending) return;
      this.active = null;
      const socket = this.socket;
      this.socket = null;
      this.resetBuffer();
      socket?.destroy();
      pending.reject(new EngineUnavailableError(`engine timed out after ${timeoutMs}ms`));
      this.pump();
    }, timeoutMs);
    this.socket?.write(`${pending.line}\n`);
  }

  private ensureSocket(): void {
    if (this.socket !== null) return;
    const socket = createConnection(this.path);
    this.socket = socket;
    this.resetBuffer();
    socket.on("data", (chunk: Buffer) => this.onData(socket, chunk));
    socket.on("error", (error: Error) => this.onClose(socket, error));
    socket.on("close", () => this.onClose(socket));
    socket.unref();
  }

  private onData(socket: Socket, chunk: Buffer): void {
    if (this.socket !== socket) return;
    // Responses can be tens of megabytes. Appending to a string per chunk is
    // quadratic in the response size; keep chunks and concatenate once at the
    // newline instead.
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(0x0a, offset);
      if (newline < 0) {
        const tail = offset === 0 ? chunk : chunk.subarray(offset);
        this.chunks.push(tail);
        this.bytes += tail.length;
        break;
      }
      const slice = chunk.subarray(offset, newline);
      offset = newline + 1;
      let line: Buffer;
      if (this.chunks.length === 0) {
        const trimmed = trimLineBuffer(slice);
        if (trimmed.length === 0) continue;
        line = Buffer.from(trimmed);
      } else {
        if (slice.length > 0) {
          this.chunks.push(slice);
          this.bytes += slice.length;
        }
        const combined = Buffer.concat(this.chunks, this.bytes);
        this.resetBuffer();
        line = trimLineBuffer(combined);
        if (line.length === 0) continue;
      }
      const pending = this.active;
      if (pending === null) continue;
      this.active = null;
      if (pending.timer !== null) clearTimeout(pending.timer);
      logTiming(`engine_${pending.command}_roundtrip`, pending.started);
      pending.resolve({
        id: pending.id,
        stdout: line,
        stderr: "",
        exitCode: null,
      });
      setImmediate(() => this.pump());
    }
  }

  private onClose(socket: Socket, error?: Error): void {
    if (this.socket !== socket) return;
    this.socket = null;
    this.resetBuffer();
    const detail = error?.message ?? "engine daemon socket closed";
    this.rejectActive(
      new EngineUnavailableError(
        `${detail} (socket ${this.path}); start shrike-engine daemon --socket ${this.path}`,
      ),
    );
    setImmediate(() => this.pump());
  }
}

const engineSocket = process.env.SHRIKE_ENGINE_SOCKET;
const engineClient = engineSocket === undefined || engineSocket === ""
  ? new EngineClient()
  : new SocketEngineClient(engineSocket);

/** Close the shared engine session; the next request starts a new process. */
export function closeEngineSession(): void {
  engineClient.close();
}

/**
 * Send one request on the shared engine session. This is shared by the parsed
 * and raw response paths so timeout and protocol handling cannot drift between
 * them.
 */
function runEngine(command: string, payload: unknown): Promise<EngineRun> {
  return engineClient.request(command, payload);
}

function isAsciiWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0d || byte === 0x0a;
}

function trimLineBuffer(buffer: Buffer): Buffer {
  let start = 0;
  let end = buffer.length;
  while (start < end) {
    const byte = buffer[start];
    if (byte === undefined || !isAsciiWhitespace(byte)) break;
    start += 1;
  }
  while (end > start) {
    const byte = buffer[end - 1];
    if (byte === undefined || !isAsciiWhitespace(byte)) break;
    end -= 1;
  }
  return start === 0 && end === buffer.length ? buffer : buffer.subarray(start, end);
}

/** Extract the single non-empty response line and validate its envelope. */
function responseLine(run: EngineRun): Buffer {
  let start = 0;
  while (start < run.stdout.length) {
    const newline = run.stdout.indexOf(0x0a, start);
    const end = newline === -1 ? run.stdout.length : newline;
    if (end > start) return run.stdout.subarray(start, end);
    start = end + 1;
  }
  throw new EngineUnavailableError(
    `engine produced no response (exit ${String(run.exitCode)})${run.stderr ? `: ${run.stderr.trim()}` : ""}`,
  );
}

/**
 * Parse a response line and return its result. Scan callers that need the raw
 * JSON use `requestEngineRaw` and only fall back to this when the response does
 * not carry the compact dependency projection.
 */
export function parseEngineLine<T = unknown>(line: string | Buffer, id: string): T {
  const parseStarted = performance.now();
  const text = typeof line === "string" ? line : line.toString("utf8");
  let response: EngineResponse;
  try {
    response = JSON.parse(text) as EngineResponse;
  } catch {
    throw new EngineUnavailableError(`engine returned invalid JSON: ${text.slice(0, 200)}`);
  }
  logTiming("engine_response_parse", parseStarted);
  if (typeof response !== "object" || response === null) {
    throw new EngineUnavailableError("engine response was not an object");
  }
  if (response.protocolVersion !== "1.0") {
    throw new EngineUnavailableError(
      `engine response protocol version ${String(response.protocolVersion)} is not supported; expected 1.0`,
    );
  }
  if (response.id !== id) {
    throw new EngineUnavailableError("engine response id did not match the request");
  }
  if (response.ok === true) {
    // A partial result is not a proof. An omitted result must fail closed,
    // exactly like a malformed response.
    if (!("result" in response) || response.result === undefined) {
      throw new EngineUnavailableError("engine response omitted the result payload");
    }
    return response.result as T;
  }
  if (response.ok === false) {
    const error = response.error;
    if (
      typeof error !== "object" || error === null ||
      typeof error.code !== "string" || typeof error.message !== "string"
    ) {
      throw new EngineUnavailableError("engine error response omitted its code or message");
    }
    throw new EngineUnavailableError(`${error.code}: ${error.message}`, error.code);
  }
  throw new EngineUnavailableError("engine response did not contain a boolean ok field");
}

/** Send one JSONL request and return the parsed result. */
export async function requestEngine<T = unknown>(
  command: string,
  payload: unknown,
): Promise<T> {
  const run = await runEngine(command, payload);
  return parseEngineLine<T>(responseLine(run), run.id);
}

export interface RawEngineResponse {
  /** The first non-empty response line, still JSON-encoded. */
  line: Buffer;
  /** Request id; pass it to `parseEngineLine` for a full decode. */
  id: string;
}

/**
 * Send one JSONL request and return the response line without decoding it.
 *
 * Large scan responses are tens of megabytes. The CLI only needs a small
 * dependency projection plus the already-serialized result, so decoding the
 * whole envelope would allocate the snapshot twice for no benefit.
 */
export async function requestEngineRaw(
  command: string,
  payload: unknown,
): Promise<RawEngineResponse> {
  const run = await runEngine(command, payload);
  return { line: responseLine(run), id: run.id };
}
