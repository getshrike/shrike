import { fileURLToPath, pathToFileURL } from "node:url";
import { relative, sep } from "node:path";

import { SHRIKE_VERSION } from "@shrike/protocol";
import { candidatesAt, candidatesToDiagnostics } from "./diagnostics.ts";
import { EngineSession, runEngineScan } from "./engine.ts";
import { encodeMessage, MessageReader, type JsonRpcMessage } from "./rpc.ts";
import { runScan, type CleanupCandidate, type ScanResult } from "./scan.ts";

export interface LspServerOptions {
  root: string;
  /** Command-line entry point used when no engine binary is available. */
  cli?: string;
  /** Engine binary; when set, one warm `serve` process serves every refresh. */
  engine?: string;
  timeoutMs?: number;
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
  debounceMs?: number;
}

export interface LspServer {
  /** Analyze now, bypassing the debounce. */
  analyze(): Promise<void>;
  close(): void;
  done: Promise<void>;
}

interface Position {
  line: number;
  character: number;
}

interface Range {
  start: Position;
  end: Position;
}

interface TextDocumentIdentifier {
  uri: string;
}

interface CodeActionParams {
  textDocument: TextDocumentIdentifier;
  range: Range;
}

interface HoverParams {
  textDocument: TextDocumentIdentifier;
  position: Position;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asCodeActionParams(value: unknown): CodeActionParams | null {
  if (!isRecord(value) || !isRecord(value.textDocument) || typeof value.textDocument.uri !== "string") {
    return null;
  }
  if (!isRecord(value.range) || !isRecord(value.range.start) || !isRecord(value.range.end)) return null;
  const start = value.range.start;
  const end = value.range.end;
  if (typeof start.line !== "number" || typeof end.line !== "number") return null;
  return {
    textDocument: { uri: value.textDocument.uri },
    range: {
      start: { line: start.line, character: 0 },
      end: { line: end.line, character: 0 },
    },
  };
}

function asHoverParams(value: unknown): HoverParams | null {
  if (!isRecord(value) || !isRecord(value.textDocument) || typeof value.textDocument.uri !== "string") {
    return null;
  }
  if (!isRecord(value.position) || typeof value.position.line !== "number") return null;
  return {
    textDocument: { uri: value.textDocument.uri },
    position: { line: value.position.line, character: 0 },
  };
}

function relativeFile(root: string, uri: string): string | null {
  if (!uri.startsWith("file://")) return null;
  let path: string;
  try {
    path = fileURLToPath(uri);
  } catch {
    return null;
  }
  const rel = relative(root, path);
  if (rel.startsWith("..") || rel === "") return null;
  return rel.split(sep).join("/");
}

function hover(candidate: CleanupCandidate): string {
  const lines = [
    `**shrike: ${candidate.kind}** (${candidate.confidence})`,
    "",
    `\`${candidate.subject}\` → \`${candidate.action}\``,
  ];
  if (candidate.evidence.length > 0) {
    lines.push("", "Evidence:");
    for (const evidence of candidate.evidence.slice(0, 5)) {
      lines.push(`- ${evidence.kind}: ${evidence.detail}`);
    }
  }
  if (candidate.gaps.length > 0) {
    lines.push("", "Gaps:");
    for (const gap of candidate.gaps.slice(0, 5)) {
      lines.push(`- ${gap.kind}: ${gap.reason}`);
    }
  }
  lines.push("", `Run \`shrike explain ${candidate.id}\` for the full plan.`);
  return lines.join("\n");
}

/**
 * Start a stdio LSP server.
 *
 * Analysis is delegated to `shrike scan --cleanup --json`; the server itself
 * never computes a candidate and never deletes anything. Code actions hand the
 * candidate to the CLI, where the verified pipeline remains the authority.
 */
export function startLspServer(options: LspServerOptions): LspServer {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const reader = new MessageReader();
  const published = new Set<string>();
  let result: ScanResult | null = null;
  let engineSession: EngineSession | null = null;
  let timer: NodeJS.Timeout | null = null;
  let closed = false;
  let running = false;
  let rerun = false;
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const send = (message: JsonRpcMessage): void => {
    if (!closed) output.write(encodeMessage(message));
  };

  const respond = (id: number | string, value: unknown): void => {
    send({ jsonrpc: "2.0", id, result: value });
  };

  const fail = (id: number | string, code: number, message: string): void => {
    send({ jsonrpc: "2.0", id, error: { code, message } });
  };

  const publish = (next: ScanResult): void => {
    const files = candidatesToDiagnostics(next);
    const seen = new Set<string>();
    for (const entry of files) {
      seen.add(entry.file);
      send({
        jsonrpc: "2.0",
        method: "textDocument/publishDiagnostics",
        params: {
          uri: pathToFileURL(`${options.root}/${entry.file}`).href,
          diagnostics: entry.diagnostics,
        },
      });
    }
    for (const file of published) {
      if (!seen.has(file)) {
        send({
          jsonrpc: "2.0",
          method: "textDocument/publishDiagnostics",
          params: { uri: pathToFileURL(`${options.root}/${file}`).href, diagnostics: [] },
        });
      }
    }
    published.clear();
    for (const file of seen) published.add(file);
  };

  const analyze = async (): Promise<void> => {
    if (closed) return;
    if (running) {
      rerun = true;
      return;
    }
    running = true;
    try {
      if (options.engine) {
        engineSession ??= new EngineSession(options.engine, options.timeoutMs);
      }
      const next = engineSession
        ? await runEngineScan(engineSession, options.root)
        : await runScan({ root: options.root, cli: options.cli });
      if (closed) return;
      result = next;
      publish(next);
    } catch (error) {
      if (closed) return;
      send({
        jsonrpc: "2.0",
        method: "window/showMessage",
        params: {
          type: 2,
          message: `shrike: analysis failed: ${error instanceof Error ? error.message : String(error)}`,
        },
      });
    } finally {
      running = false;
      if (rerun && !closed) {
        rerun = false;
        schedule();
      }
    }
  };

  const schedule = (): void => {
    if (closed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void analyze();
    }, options.debounceMs ?? 250);
  };

  const handleRequest = (message: JsonRpcMessage): void => {
    const id = message.id;
    if (id === undefined) return;
    switch (message.method) {
      case "initialize":
        respond(id, {
          capabilities: {
            textDocumentSync: 1,
            codeActionProvider: true,
            hoverProvider: true,
            workspace: { workspaceFolders: { supported: true } },
          },
          serverInfo: { name: "shrike", version: SHRIKE_VERSION },
        });
        return;
      case "shutdown":
        respond(id, null);
        return;
      case "textDocument/codeAction": {
        const params = asCodeActionParams(message.params);
        if (!params || !result) {
          respond(id, []);
          return;
        }
        const file = relativeFile(options.root, params.textDocument.uri);
        if (!file) {
          respond(id, []);
          return;
        }
        const candidates = candidatesAt(result, file, params.range.start.line, params.range.end.line);
        respond(id, candidates.flatMap((candidate) => {
          const actions: unknown[] = [{
            title: `Shrike: explain ${candidate.kind}`,
            kind: "quickfix",
            command: {
              title: "Explain candidate",
              command: "shrike.explain",
              arguments: [candidate.id],
            },
          }];
          if (candidate.confidence !== "blocked") {
            actions.push({
              title: `Shrike: remove ${candidate.kind} with verification`,
              kind: "quickfix",
              isPreferred: candidate.confidence === "proven",
              command: {
                title: "Remove with verified cleanup",
                command: "shrike.clean",
                arguments: [candidate.subject],
              },
            });
          }
          return actions;
        }));
        return;
      }
      case "textDocument/hover": {
        const params = asHoverParams(message.params);
        if (!params || !result) {
          respond(id, null);
          return;
        }
        const file = relativeFile(options.root, params.textDocument.uri);
        if (!file) {
          respond(id, null);
          return;
        }
        const candidates = candidatesAt(result, file, params.position.line, params.position.line);
        const candidate = candidates[0];
        if (!candidate) {
          respond(id, null);
          return;
        }
        const diagnostic = candidatesToDiagnostics(result)
          .find((entry) => entry.file === file)
          ?.diagnostics.find((entry) => entry.data.candidate === candidate.id);
        respond(id, {
          contents: { kind: "markdown", value: hover(candidate) },
          ...(diagnostic ? { range: diagnostic.range } : {}),
        });
        return;
      }
      default:
        fail(id, -32601, `method not found: ${message.method ?? ""}`);
    }
  };

  const handleNotification = (message: JsonRpcMessage): void => {
    switch (message.method) {
      case "initialized":
        schedule();
        return;
      case "textDocument/didOpen":
      case "textDocument/didChange":
      case "textDocument/didSave":
      case "workspace/didChangeWatchedFiles":
        schedule();
        return;
      case "textDocument/didClose":
        return;
      case "exit":
        close();
        return;
      default:
        return;
    }
  };

  const handle = (message: JsonRpcMessage): void => {
    if (closed) return;
    try {
      if (message.id !== undefined && message.method !== undefined) handleRequest(message);
      else if (message.method !== undefined) handleNotification(message);
    } catch (error) {
      if (message.id !== undefined) {
        fail(message.id, -32603, error instanceof Error ? error.message : String(error));
      }
    }
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    if (timer) clearTimeout(timer);
    engineSession?.close();
    engineSession = null;
    resolveDone();
  };

  input.on("data", (chunk: Buffer | string) => {
    for (const message of reader.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))) {
      handle(message);
    }
  });
  input.on("end", close);
  input.on("error", close);

  return { analyze, close, done };
}
