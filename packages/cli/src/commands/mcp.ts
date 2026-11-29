import { createInterface } from "node:readline";

import type { ParsedArgs } from "../args.ts";
import { cliEntry } from "../entry.ts";
import { ExitCode, UsageError } from "../errors.ts";
import { safeRelativePath } from "../recovery.ts";
import { VERSION } from "../version.ts";

export const MCP_MAX_OUTPUT = 256 * 1024;

interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/**
 * Every MCP tool is a bounded read. The server never applies a deletion; a
 * plan returned here is executed by the agent through the CLI, where the
 * verifier owns the revert-or-keep decision.
 */
const MCP_TOOLS: McpTool[] = [
  {
    name: "shrike_delta",
    description: "Whole-graph PR orphan delta",
    inputSchema: { type: "object", properties: { base: { type: "string" } } },
  },
  {
    name: "shrike_plan",
    description: "Verified deletion batches",
    inputSchema: { type: "object", properties: { base: { type: "string" } } },
  },
  {
    name: "shrike_proof",
    description: "Witness or proof trace",
    inputSchema: {
      type: "object",
      properties: { symbol: { type: "string" } },
      required: ["symbol"],
    },
  },
  {
    name: "shrike_receipt",
    description: "Show or list verified deletion receipts",
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
  },
  {
    name: "shrike_cleanup_candidates",
    description: "Filtered, capped cleanup candidates with impact and confidence",
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string" },
        confidence: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 1000 },
      },
    },
  },
  {
    name: "shrike_explain_candidate",
    description: "Evidence, gaps, and verification plan for one candidate",
    inputSchema: {
      type: "object",
      properties: { candidate: { type: "string" } },
      required: ["candidate"],
    },
  },
  {
    name: "shrike_verify_deletion",
    description: "Plan a deletion and return the verifier command; never applies",
    inputSchema: {
      type: "object",
      properties: { base: { type: "string" } },
    },
  },
  {
    name: "shrike_duplication_groups",
    description: "Clone groups and duplicated percentage",
    inputSchema: {
      type: "object",
      properties: { limit: { type: "integer", minimum: 1, maximum: 1000 } },
    },
  },
  {
    name: "shrike_coverage_status",
    description: "Per-candidate coverage joined to snapshot symbols",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        mode: { type: "string", enum: ["runtime", "tests"] },
      },
      required: ["path"],
    },
  },
  {
    name: "shrike_session_cleanup_brief",
    description: "Bounded post-agent cleanup brief for a session base",
    inputSchema: {
      type: "object",
      properties: { base: { type: "string" } },
      required: ["base"],
    },
  },
  {
    name: "shrike_cleanup_budget",
    description: "Current dead weight, duplication, and unused dependency budget",
    inputSchema: { type: "object", properties: {} },
  },
];

export function validateMcpArgument(name: string, value: string): void {
  if (name === "base") {
    if (
      value.startsWith("-") ||
      value.includes("..") ||
      !/^[A-Za-z0-9._/@{}^~:-]+$/.test(value)
    ) {
      throw new UsageError(`invalid base ref: ${value}`);
    }
    return;
  }
  if (name === "symbol") {
    if (!/^[^#]+#.+$/.test(value)) throw new UsageError("symbol must look like path#Name");
    safeRelativePath(value.slice(0, value.indexOf("#")));
    return;
  }
  if (name === "id" && !/^rcpt_[A-Za-z0-9]{8,64}$/.test(value)) {
    throw new UsageError("receipt id must look like rcpt_<hex>");
  }
  if (name === "candidate") {
    if (value.length === 0 || value.length > 512 || value.startsWith("-")) {
      throw new UsageError(`invalid candidate: ${value}`);
    }
    return;
  }
  if (name === "path") {
    safeRelativePath(value);
    return;
  }
  if (name === "kind" || name === "confidence" || name === "mode") {
    if (!/^[a-z][a-z-]{0,63}$/.test(value)) {
      throw new UsageError(`invalid ${name}: ${value}`);
    }
  }
}

function optionalString(args: Record<string, unknown>, name: string): string | undefined {
  const value = args[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new UsageError(`${name} must be a string`);
  validateMcpArgument(name, value);
  return value;
}

function optionalLimit(args: Record<string, unknown>): number | undefined {
  const value = args.limit;
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 1000) {
    throw new UsageError("limit must be an integer between 1 and 1000");
  }
  return value;
}

function json<T>(text: string): T {
  return JSON.parse(text) as T;
}

async function runTool(
  root: string,
  cli: string,
  name: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const base = optionalString(args, "base");
  const limit = optionalLimit(args);
  const pushBase = (argv: string[]): string[] => (base ? [...argv, "--base", base] : argv);
  let argv: string[];
  switch (name) {
    case "shrike_delta":
      argv = pushBase([process.execPath, cli, "delta", "--json"]);
      break;
    case "shrike_plan":
      argv = pushBase([process.execPath, cli, "plan", "--json"]);
      break;
    case "shrike_proof": {
      const symbol = optionalString(args, "symbol");
      if (!symbol) throw new UsageError("proof requires a symbol");
      argv = [process.execPath, cli, "proof", symbol, "--json"];
      break;
    }
    case "shrike_receipt": {
      const id = optionalString(args, "id");
      argv = [process.execPath, cli, "receipt", ...(id ? [id] : []), "--json"];
      break;
    }
    case "shrike_cleanup_candidates":
      argv = [process.execPath, cli, "explain", "--all", "--json"];
      break;
    case "shrike_explain_candidate": {
      const candidate = optionalString(args, "candidate");
      if (!candidate) throw new UsageError("explain_candidate requires a candidate");
      argv = [process.execPath, cli, "explain", candidate, "--json"];
      break;
    }
    case "shrike_verify_deletion":
      argv = base
        ? [process.execPath, cli, "plan", "--base", base, "--json"]
        : [process.execPath, cli, "clean", "--all", "--dry-run", "--json"];
      break;
    case "shrike_duplication_groups":
      argv = [process.execPath, cli, "dupes", "--json"];
      break;
    case "shrike_coverage_status": {
      const path = optionalString(args, "path");
      if (!path) throw new UsageError("coverage_status requires a path");
      const mode = optionalString(args, "mode") ?? "runtime";
      argv = [
        process.execPath,
        cli,
        "coverage",
        mode === "tests" ? "--tests" : "--runtime",
        path,
        "--json",
      ];
      break;
    }
    case "shrike_session_cleanup_brief": {
      const sessionBase = optionalString(args, "base");
      if (!sessionBase) throw new UsageError("session_cleanup_brief requires a base");
      argv = [
        process.execPath,
        cli,
        "session",
        "brief",
        "--base",
        sessionBase,
        "--json",
      ];
      break;
    }
    case "shrike_cleanup_budget":
      argv = [process.execPath, cli, "scan", "--cleanup", "--json"];
      break;
    default:
      throw new UsageError("unknown tool");
  }

  const output = await runCli(root, argv);
  // Read-only commands use exit 1 for findings while still emitting JSON.
  if (output.code !== ExitCode.OK && output.code !== ExitCode.FINDINGS) {
    throw new UsageError(`tool failed with exit ${output.code}`);
  }
  const parsed = json<Record<string, unknown>>(output.stdout);

  if (name === "shrike_cleanup_candidates") {
    const kind = optionalString(args, "kind");
    const confidence = optionalString(args, "confidence");
    const all = Array.isArray(parsed.candidates)
      ? (parsed.candidates as Array<Record<string, unknown>>)
      : [];
    const filtered = all.filter(
      (candidate) =>
        (kind === undefined || candidate.kind === kind) &&
        (confidence === undefined || candidate.confidence === confidence),
    );
    return {
      schemaVersion: parsed.schemaVersion,
      graphHash: parsed.graphHash,
      candidates: filtered.slice(0, limit ?? 100),
      summary: parsed.summary,
    };
  }
  if (name === "shrike_duplication_groups") {
    const groups = Array.isArray(parsed.cloneGroups)
      ? (parsed.cloneGroups as unknown[])
      : [];
    return {
      schemaVersion: parsed.schemaVersion,
      summary: parsed.summary,
      cloneGroups: groups.slice(0, limit ?? 100),
    };
  }
  if (name === "shrike_cleanup_budget") {
    const cleanup = parsed.cleanup as Record<string, unknown> | undefined;
    // Duplication is a separate opt-in analysis; keep it bounded and let a
    // failure degrade to `null` instead of failing the whole budget read.
    let duplication: Record<string, unknown> | null = null;
    let cloneGroups: unknown[] = [];
    const dupesOutput = await runCli(root, [process.execPath, cli, "dupes", "--json"]);
    if (dupesOutput.code === ExitCode.OK || dupesOutput.code === ExitCode.FINDINGS) {
      const report = json<Record<string, unknown>>(dupesOutput.stdout);
      duplication = (report.summary as Record<string, unknown> | undefined) ?? null;
      cloneGroups = Array.isArray(report.cloneGroups)
        ? report.cloneGroups.slice(0, limit ?? 20)
        : [];
    }
    return {
      schemaVersion: parsed.schemaVersion,
      cleanup: cleanup?.summary ?? null,
      dependencies: parsed.dependencies ?? null,
      duplication,
      cloneGroups,
    };
  }
  return parsed;
}

export async function mcpCommand(root: string, args: ParsedArgs): Promise<number> {
  if (args.positionals[0] !== "serve") throw new UsageError("usage: shrike mcp serve");
  const cli = cliEntry(import.meta.dirname);
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let request: { id?: unknown; method?: string; params?: { name?: string; arguments?: unknown } };
    try { request = JSON.parse(line); } catch { continue; }
    const respond = (result: unknown) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id ?? null, result })}\n`);
    const fail = (code: number, message: string) =>
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: request.id ?? null, error: { code, message } })}\n`);
    if (request.method === "initialize") {
      respond({ protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "shrike", version: VERSION } });
    } else if (request.method === "tools/list") {
      respond({ tools: MCP_TOOLS });
    } else if (request.method === "tools/call") {
      const name = request.params?.name ?? "";
      if (!MCP_TOOLS.some((tool) => tool.name === name)) {
        fail(-32601, "unknown tool");
        continue;
      }
      const toolArgs = (request.params?.arguments ?? {}) as Record<string, unknown>;
      try {
        const result = await runTool(root, cli, name, toolArgs);
        const text = JSON.stringify(result, null, 2);
        respond({
          content: [{
            type: "text",
            text: text.length > MCP_MAX_OUTPUT
              ? `${text.slice(0, MCP_MAX_OUTPUT)}\n[truncated at ${MCP_MAX_OUTPUT} bytes]`
              : text,
          }],
          isError: false,
        });
      } catch (error) {
        if (error instanceof UsageError && error.message === "unknown tool") {
          fail(-32601, "unknown tool");
        } else {
          fail(-32602, error instanceof Error ? error.message : String(error));
        }
      }
    } else if (request.id !== undefined) {
      fail(-32601, "method not found");
    }
  }
  return ExitCode.OK;
}

export async function runCli(root: string, argv: string[]): Promise<{ code: number; stdout: string }> {
  const { spawn } = await import("node:child_process");
  return new Promise((resolveRun) => {
    const child = spawn(argv[0]!, argv.slice(1), { cwd: root, stdio: ["ignore", "pipe", "inherit"] });
    let stdout = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => { stdout += chunk; });
    child.on("close", (code) => resolveRun({ code: code ?? 4, stdout }));
  });
}
