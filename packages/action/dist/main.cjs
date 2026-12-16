#!/usr/bin/env node
"use strict";

// src/inputs.ts
var import_node_fs = require("node:fs");
function input(name, fallback = "") {
  const upper = name.toUpperCase();
  return process.env[`INPUT_${upper}`] ?? process.env[`INPUT_${upper.replace(/-/g, "_")}`] ?? fallback;
}
function writeOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) (0, import_node_fs.appendFileSync)(process.env.GITHUB_OUTPUT, `${name}=${value}
`);
}
function writeSummary(text) {
  const path = process.env.GITHUB_STEP_SUMMARY;
  if (path) (0, import_node_fs.appendFileSync)(path, `${text}
`);
}
function baseRef(configured, env = process.env) {
  if (configured) return configured;
  if (env.GITHUB_BASE_REF) return `origin/${env.GITHUB_BASE_REF}`;
  return "origin/main";
}
function eventPayload() {
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path || !(0, import_node_fs.existsSync)(path)) return null;
  try {
    return JSON.parse((0, import_node_fs.readFileSync)(path, "utf8"));
  } catch {
    return null;
  }
}
function pullRequestNumber(event = eventPayload()) {
  const number = event?.pull_request?.number;
  return typeof number === "number" ? number : null;
}
function repositoryName(event = eventPayload()) {
  const fromEvent = event?.repository?.full_name;
  if (typeof fromEvent === "string" && fromEvent.includes("/")) return fromEvent;
  const fromEnv = process.env.GITHUB_REPOSITORY ?? "";
  return fromEnv.includes("/") ? fromEnv : null;
}
function headRef() {
  const head = process.env.GITHUB_HEAD_REF ?? "";
  if (head) return head.startsWith("refs/") ? head : `refs/heads/${head}`;
  return process.env.GITHUB_REF ?? "refs/heads/main";
}
function isForkPullRequest() {
  const eventName = process.env.GITHUB_EVENT_NAME ?? "";
  if (!eventName.startsWith("pull_request")) return false;
  const path = process.env.GITHUB_EVENT_PATH;
  if (!path || !(0, import_node_fs.existsSync)(path)) return true;
  try {
    const event = JSON.parse((0, import_node_fs.readFileSync)(path, "utf8"));
    const head = event.pull_request?.head?.repo?.full_name;
    const base = event.repository?.full_name;
    return typeof head === "string" && typeof base === "string" && head !== base;
  } catch {
    return true;
  }
}

// src/delta.ts
var import_node_child_process2 = require("node:child_process");
var import_node_fs3 = require("node:fs");
var import_node_path2 = require("node:path");

// src/comment.ts
var COMMENT_MARKER = "<!-- shrike-delta -->";
async function api(token, method, path, body) {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28"
    },
    body: body === void 0 ? void 0 : JSON.stringify(body)
  });
  const json = await response.json().catch(() => null);
  return { status: response.status, json };
}
async function commentOnPullRequest(token, summary) {
  const repository = repositoryName();
  const number = pullRequestNumber();
  if (!token || !repository || number === null) return false;
  const body = `${COMMENT_MARKER}
${summary.trim()}
`;
  try {
    const list = await api(token, "GET", `/repos/${repository}/issues/${number}/comments?per_page=100`);
    if (list.status < 200 || list.status >= 300) {
      process.stderr.write(
        `shrike: could not list PR comments (HTTP ${list.status}); skipping PR comment
`
      );
      return false;
    }
    const comments = Array.isArray(list.json) ? list.json : [];
    const existing = comments.find((comment) => (comment.body ?? "").includes(COMMENT_MARKER));
    const result = existing ? await api(token, "PATCH", `/repos/${repository}/issues/comments/${existing.id}`, { body }) : await api(token, "POST", `/repos/${repository}/issues/${number}/comments`, { body });
    if (result.status < 200 || result.status >= 300) {
      process.stderr.write(`shrike: could not post PR comment (HTTP ${result.status})
`);
      return false;
    }
    return true;
  } catch (error) {
    process.stderr.write(
      `shrike: PR comment failed (${error instanceof Error ? error.message : String(error)})
`
    );
    return false;
  }
}

// src/cli.ts
var import_node_child_process = require("node:child_process");
var import_node_fs2 = require("node:fs");
var import_node_module = require("node:module");
var import_node_path = require("node:path");
function resolveCli(root) {
  const configured = process.env.SHRIKE_CLI;
  if (configured) {
    return /\.(?:c|m)?js$/i.test(configured) ? { command: process.execPath, args: [configured] } : { command: configured, args: [] };
  }
  try {
    const require2 = (0, import_node_module.createRequire)((0, import_node_path.join)(root, "package.json"));
    const candidates = [];
    for (const specifier of ["getshrike/package.json", "getshrike"]) {
      try {
        const resolved = require2.resolve(specifier);
        const packageRoot = specifier.endsWith("package.json") ? (0, import_node_path.dirname)(resolved) : (0, import_node_path.dirname)((0, import_node_path.dirname)(resolved));
        candidates.push((0, import_node_path.join)(packageRoot, "bin", "shrike.mjs"));
      } catch {
      }
    }
    const launcher = candidates.find((path) => (0, import_node_fs2.existsSync)(path));
    if (launcher) return { command: process.execPath, args: [launcher] };
  } catch {
  }
  const probe = (0, import_node_child_process.spawnSync)(process.platform === "win32" ? "where" : "which", ["shrike"], {
    cwd: root,
    encoding: "utf8"
  });
  if (probe.status === 0) return { command: "shrike", args: [] };
  throw new Error(
    "shrike was not found. Run `npm install -D getshrike` before this action, or set SHRIKE_CLI to the launcher path."
  );
}

// src/delta.ts
async function runDelta(root, base, maxItems, failOn, token) {
  const jsonPath = (0, import_node_path2.join)(root, ".shrike", "action-delta.json");
  (0, import_node_fs3.mkdirSync)((0, import_node_path2.dirname)(jsonPath), { recursive: true });
  const cli = resolveCli(root);
  const result = (0, import_node_child_process2.spawnSync)(
    cli.command,
    [...cli.args, "delta", "--base", base, "--json", "--allow-dirty", "--fail-on", "never"],
    { cwd: root, encoding: "utf8" }
  );
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (result.error) process.stderr.write(`shrike: failed to run ${cli.command}: ${result.error.message}
`);
  if (stderr.trim()) process.stderr.write(stderr);
  let summary = "## Shrike orphan delta\n\n";
  let count = 0;
  let fileCount = 0;
  let delta;
  try {
    delta = JSON.parse(stdout);
  } catch {
    summary += `Delta did not produce JSON (exit ${String(result.status)}).
`;
    (0, import_node_fs3.rmSync)(jsonPath, { force: true });
    writeSummary(summary);
    writeOutput("count", "0");
    writeOutput("files", "0");
    writeOutput("delta-path", "");
    return result.status !== null && result.status > 1 ? result.status : 4;
  }
  count = delta.newlyDead?.length ?? 0;
  fileCount = delta.newlyDeadFiles?.length ?? 0;
  if (delta.incomparable) {
    const reason = delta.incomparable.reason ?? "snapshots are not comparable";
    summary += `**Incomparable snapshots** \u2014 no deletion claim made (${reason}).
`;
    process.stderr.write(`::warning title=Shrike delta incomparable::${reason}
`);
  } else if (count === 0) summary += "No newly dead code.\n";
  else {
    summary += `**${count}** newly dead symbol(s)`;
    summary += fileCount > 0 ? ` in ${fileCount} newly dead file(s).
` : ".\n";
    summary += `
| Symbol | File | Lines |
|---|---|---|
`;
    for (const item of delta.newlyDead ?? []) {
      summary += `| \`${item.symbol}\` | \`${item.file}\` | ${item.estimatedLines} |
`;
    }
    for (const file of delta.newlyDeadFiles ?? []) summary += `| (file) | \`${file}\` | \u2014 |
`;
  }
  if (stdout.trim()) (0, import_node_fs3.writeFileSync)(jsonPath, stdout);
  else (0, import_node_fs3.rmSync)(jsonPath, { force: true });
  writeSummary(summary);
  writeOutput("count", String(count));
  writeOutput("files", String(fileCount));
  if ((0, import_node_fs3.existsSync)(jsonPath)) writeOutput("delta-path", jsonPath);
  if (result.status !== null && result.status > 1) return result.status;
  if (failOn === "newly-dead" && token) {
    await commentOnPullRequest(token, summary);
  }
  if (delta.incomparable && failOn === "newly-dead") return 1;
  if (maxItems > 0 && count > maxItems) return 1;
  if (failOn === "newly-dead" && count > 0) return 1;
  return 0;
}

// src/prune.ts
var import_node_child_process3 = require("node:child_process");
var BOT_IDENTITY = {
  GIT_AUTHOR_NAME: "github-actions[bot]",
  GIT_AUTHOR_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com",
  GIT_COMMITTER_NAME: "github-actions[bot]",
  GIT_COMMITTER_EMAIL: "41898282+github-actions[bot]@users.noreply.github.com"
};
function commitEnv(root) {
  const author = (0, import_node_child_process3.spawnSync)("git", ["var", "GIT_AUTHOR_IDENT"], { cwd: root, encoding: "utf8" });
  const committer = (0, import_node_child_process3.spawnSync)("git", ["var", "GIT_COMMITTER_IDENT"], { cwd: root, encoding: "utf8" });
  if (author.status === 0 && committer.status === 0) return { ...process.env };
  return { ...process.env, ...BOT_IDENTITY };
}
function runPrune(root, base, token = "") {
  if (isForkPullRequest()) {
    process.stderr.write("shrike: refusing prune on a fork pull request (write token is not trusted)\n");
    return 2;
  }
  const cli = resolveCli(root);
  const env = token ? { ...commitEnv(root), GH_TOKEN: token, GITHUB_TOKEN: token } : commitEnv(root);
  const result = (0, import_node_child_process3.spawnSync)(cli.command, [...cli.args, "prune", "--base", base, "--json", "--pr"], {
    cwd: root,
    encoding: "utf8",
    env
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (result.error) process.stderr.write(`shrike: failed to run ${cli.command}: ${result.error.message}
`);
  if (stderr.trim()) process.stderr.write(stderr);
  let outcome = "unknown";
  let receipts = [];
  try {
    const parsed = JSON.parse(stdout);
    outcome = parsed.outcome ?? "unknown";
    receipts = parsed.receipts ?? [];
  } catch {
  }
  writeSummary(
    `## Shrike verified cleanup

Outcome: **${outcome}**

` + (receipts.length > 0 ? `Receipts: ${receipts.length}
` : "")
  );
  writeOutput("outcome", outcome);
  writeOutput("receipts", String(receipts.length));
  return result.status ?? 4;
}

// src/report.ts
var import_node_child_process4 = require("node:child_process");
var import_node_fs4 = require("node:fs");
var import_node_path3 = require("node:path");
var import_node_zlib = require("node:zlib");
async function uploadSarif(token, sarifJson) {
  const repository = repositoryName();
  const commitSha = process.env.GITHUB_SHA ?? "";
  if (!repository || !commitSha) return false;
  try {
    const response = await fetch(`https://api.github.com/repos/${repository}/code-scanning/sarifs`, {
      method: "POST",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "x-github-api-version": "2022-11-28"
      },
      body: JSON.stringify({
        commit_sha: commitSha,
        ref: headRef(),
        sarif: (0, import_node_zlib.gzipSync)(Buffer.from(sarifJson, "utf8")).toString("base64")
      })
    });
    if (response.status < 200 || response.status >= 300) {
      process.stderr.write(`shrike: SARIF upload failed (HTTP ${response.status})
`);
      return false;
    }
    return true;
  } catch (error) {
    process.stderr.write(
      `shrike: SARIF upload failed (${error instanceof Error ? error.message : String(error)})
`
    );
    return false;
  }
}
async function runReport(root, base, configuredBase, failOn, token) {
  const sarifPath = (0, import_node_path3.join)(root, ".shrike", "report.sarif");
  (0, import_node_fs4.mkdirSync)((0, import_node_path3.dirname)(sarifPath), { recursive: true });
  const cli = resolveCli(root);
  const args = [...cli.args, "report", "--format", "sarif"];
  if (configuredBase) args.push("--base", base);
  const result = (0, import_node_child_process4.spawnSync)(cli.command, args, { cwd: root, encoding: "utf8" });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  if (result.error) process.stderr.write(`shrike: failed to run ${cli.command}: ${result.error.message}
`);
  if (stderr.trim()) process.stderr.write(stderr);
  let count = 0;
  try {
    const sarif = JSON.parse(stdout);
    count = sarif.runs?.[0]?.results?.length ?? 0;
  } catch {
    writeSummary(`## Shrike report

Report did not produce SARIF (exit ${String(result.status)}).
`);
    (0, import_node_fs4.rmSync)(sarifPath, { force: true });
    writeOutput("count", "0");
    writeOutput("sarif-path", "");
    return result.status !== null && result.status > 1 ? result.status : 4;
  }
  (0, import_node_fs4.writeFileSync)(sarifPath, stdout);
  const uploaded = token ? await uploadSarif(token, stdout) : false;
  writeSummary(
    `## Shrike report

**${count}** finding(s) in SARIF report${uploaded ? " (uploaded to code scanning)" : ""}. Artifact: \`.shrike/report.sarif\`.
`
  );
  writeOutput("count", String(count));
  if ((0, import_node_fs4.existsSync)(sarifPath)) writeOutput("sarif-path", sarifPath);
  if (result.status !== null && result.status > 1) return result.status;
  if (failOn === "newly-dead" && count > 0) return 1;
  return 0;
}

// src/main.ts
async function run() {
  const root = process.env.GITHUB_WORKSPACE ?? process.cwd();
  const configuredBase = input("base");
  const base = baseRef(configuredBase);
  const mode = input("mode", "delta");
  const maxItems = Number(input("max-items", "0"));
  const failOn = input("fail-on", "never");
  const token = input("token");
  if (mode !== "delta" && mode !== "prune" && mode !== "report") {
    process.stderr.write(`shrike: unknown mode ${mode}; expected delta, prune, or report
`);
    return 2;
  }
  if (mode !== "prune" && failOn !== "newly-dead" && failOn !== "never") {
    process.stderr.write(`shrike: unknown fail-on ${failOn}; expected newly-dead or never
`);
    return 2;
  }
  try {
    if (mode === "prune") return runPrune(root, base, token);
    if (mode === "report") return await runReport(root, base, configuredBase, failOn, token);
    return await runDelta(root, base, maxItems, failOn, token);
  } catch (error) {
    process.stderr.write(`shrike: ${error instanceof Error ? error.message : String(error)}
`);
    return 4;
  }
}
run().then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`shrike: ${error instanceof Error ? error.message : String(error)}
`);
    process.exit(4);
  }
);
