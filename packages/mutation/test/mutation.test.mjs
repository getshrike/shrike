import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { generateMutants, hasTopLevelSideEffect, mutantsForSource, runMutation } from "../src/index.ts";

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "shrike-mutation-"));
  mkdirSync(join(root, "src"), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const source = `export function pick(flag: boolean, count: number) {
  if (flag === true && count >= 2) {
    return count * 2;
  }
  const value = obj?.name;
  console.log("value", value);
  return "none";
}
`;

test("every mutator produces at least one deterministic mutant", () => {
  const first = mutantsForSource("src/a.ts", source);
  const second = mutantsForSource("src/a.ts", source);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  const mutators = new Set(first.map((mutant) => mutant.mutator));
  for (const name of [
    "boolean", "comparison", "boundary", "arithmetic", "optional-chain",
    "return-value", "string-literal", "remove-call",
  ]) {
    assert(mutators.has(name), `missing mutator ${name}`);
  }
  assert(first.every((mutant) => mutant.original !== mutant.replacement));
});

test("a killed mutant flips a test result and the file is restored", async (t) => {
  const root = workspace(t);
  writeFileSync(join(root, "src", "a.ts"), "export const flag = true;\n");
  const report = await runMutation(root, ["src/a.ts"], {
    testCommand: "node -e \"process.exit(require('fs').readFileSync('src/a.ts','utf8').includes('true')?0:1)\"",
    timeoutMs: 10_000,
  });
  assert.equal(report.summary.killed, 1);
  assert.equal(report.summary.survived, report.summary.total - 1);
  assert.equal(readFileSync(join(root, "src", "a.ts"), "utf8"), "export const flag = true;\n");
});

test("the mutation report is byte-identical across two runs", async (t) => {
  const root = workspace(t);
  writeFileSync(join(root, "src", "a.ts"), "export const flag = true;\n");
  const options = {
    testCommand: "node -e \"process.exit(require('fs').readFileSync('src/a.ts','utf8').includes('true')?0:1)\"",
    timeoutMs: 10_000,
  };
  const first = await runMutation(root, ["src/a.ts"], options);
  const second = await runMutation(root, ["src/a.ts"], options);
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert(first.mutants.every((mutant) => !("durationMs" in mutant)));
});

test("a failing baseline runs no mutants", async (t) => {
  const root = workspace(t);
  writeFileSync(join(root, "src", "a.ts"), "export const flag = true;\n");
  const report = await runMutation(root, ["src/a.ts"], {
    testCommand: "node -e \"process.exit(1)\"",
    timeoutMs: 10_000,
  });
  assert.equal(report.mutants.length, 0);
  assert.equal(report.diagnostics[0]?.code, "baseline-failed");
});

test("a mutant timeout is reported as timeout, not survived", async (t) => {
  const root = workspace(t);
  writeFileSync(join(root, "src", "a.ts"), "export const flag = true;\n");
  const report = await runMutation(root, ["src/a.ts"], {
    testCommand: "node -e \"const s=require('fs').readFileSync('src/a.ts','utf8'); if(!s.includes('true')) setTimeout(()=>{},5000);\"",
    timeoutMs: 100,
  });
  assert.equal(report.summary.timeout, 1);
  assert.equal(report.summary.killed, 0);
});

test("mutants sort by file, span, then mutator", (t) => {
  const root = workspace(t);
  writeFileSync(join(root, "src", "b.ts"), "export const b = 1 < 2;\n");
  writeFileSync(join(root, "src", "a.ts"), "export const a = true;\n");
  const mutants = generateMutants(root, ["src/b.ts", "src/a.ts"]);
  assert.deepEqual(mutants.map((mutant) => mutant.file), [...mutants.map((mutant) => mutant.file)].sort());
  for (let index = 1; index < mutants.length; index += 1) {
    const left = mutants[index - 1];
    const right = mutants[index];
    assert(
      left.file < right.file ||
      (left.file === right.file && left.span.start <= right.span.start),
      "mutants are not sorted",
    );
  }
});

test("vendor and generated files are never mutated", (t) => {
  const root = workspace(t);
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(root, "node_modules", "pkg", "x.ts"), "export const flag = true;\n");
  writeFileSync(join(root, "src", "generated.ts"), "// @generated\nexport const flag = true;\n");
  writeFileSync(join(root, "src", "a.ts"), "export const flag = true;\n");
  const mutants = generateMutants(root, [
    "node_modules/pkg/x.ts",
    "src/generated.ts",
    "src/a.ts",
  ]);
  assert(mutants.length > 0);
  assert(mutants.every((mutant) => mutant.file === "src/a.ts"));
});

test("top-level side effects require --unsafe", (t) => {
  const root = workspace(t);
  writeFileSync(join(root, "src", "side.ts"), "process.exit(0);\nexport const flag = true;\n");
  assert.equal(generateMutants(root, ["src/side.ts"]).length, 0);
  assert(generateMutants(root, ["src/side.ts"], { unsafe: true }).length > 0);
  assert.equal(
    hasTopLevelSideEffect("export function stop() { process.exit(1); }\n"),
    false,
    "a side effect inside a function body is not a module-load side effect",
  );
});

test("a call in a later declarator on the same line is still a side effect", () => {
  assert.equal(hasTopLevelSideEffect("const a = 1; let b = read();\n"), true);
  assert.equal(hasTopLevelSideEffect("const a = 1; let b = 2;\n"), false);
  assert.equal(hasTopLevelSideEffect("const make = () => 1;\n"), false);
});

test("a long declaration line is checked without backtracking", { timeout: 2000 }, () => {
  assert.equal(hasTopLevelSideEffect(`${"const a ".repeat(5000)}= 1;\n`), false);
});

test("AST spans ignore regex literals, JSX text, and generic type arguments", () => {
  const source = [
    "const pattern = /a != b/;",
    "const map: Map<string, Array<number>> = new Map();",
    'const view = <div title="true">{flag === true ? "yes" : "no"}</div>;',
    "export function check(flag: boolean) { return flag !== false; }",
    "",
  ].join("\n");
  const mutants = mutantsForSource("src/view.tsx", source);
  assert.ok(mutants.some((mutant) => mutant.mutator === "comparison"));
  assert.ok(mutants.some((mutant) => mutant.original === "==="));
  assert.ok(
    mutants.every((mutant) => mutant.mutator !== "boundary"),
    "generic angle brackets must not become boundary mutants",
  );
  assert.ok(
    mutants.every((mutant) => mutant.original !== "!="),
    "a regex literal must not produce a comparison mutant",
  );
});

test("comments, strings, and function bodies are not module-load side effects", () => {
  assert.equal(
    hasTopLevelSideEffect('// process.exit(0)\nconst label = "process.exit(0)";\n'),
    false,
  );
  assert.equal(hasTopLevelSideEffect("const pattern = /a{2}/;\n"), false);
  assert.equal(
    hasTopLevelSideEffect("export class A { usage() { process.exit(1); } }\n"),
    false,
  );
  assert.equal(
    hasTopLevelSideEffect("export class A { static { process.exit(1); } }\n"),
    true,
  );
  assert.equal(hasTopLevelSideEffect("export const value = { nested: { a: 1 } };\n"), false);
  assert.equal(hasTopLevelSideEffect("export const value = make();\n"), true);
});

test("public API files require --include-public", (t) => {
  const root = workspace(t);
  writeFileSync(join(root, "src", "public.ts"), "export const flag = true;\n");
  const publicFiles = new Set(["src/public.ts"]);
  assert.equal(generateMutants(root, ["src/public.ts"], { publicFiles }).length, 0);
  assert(generateMutants(root, ["src/public.ts"], { publicFiles, includePublic: true }).length > 0);
});

test("inert syntax never contributes an operator or boundary mutant", () => {
  const inert = [
    { name: "line-comment", token: "!=", source: "// a != b\nexport const value = 1;\n" },
    { name: "block-comment", token: "!==", source: "/* a !== b */\nexport const value = 1;\n" },
    { name: "string-literal", token: "!=", source: 'export const note = "a != b";\n' },
    { name: "template-literal", token: ">=", source: "export const note = `a >= b`;\n" },
    { name: "regex-literal", token: "!=", source: "export const pattern = /a != b/g;\n" },
    { name: "jsx-text", token: "===", source: "export const A = () => <div>a === b</div>;\n" },
    { name: "generic-arguments", token: ">", source: "export const map: Map<string, Set<number>> = new Map();\n" },
  ];
  for (const item of inert) {
    const mutants = mutantsForSource("src/inert.tsx", item.source);
    assert.equal(
      mutants.some((mutant) => mutant.original === item.token),
      false,
      `${item.name}: inert ${item.token} became a mutant`,
    );
    assert.equal(
      mutants.some((mutant) => mutant.mutator === "boundary" && item.name === "generic-arguments"),
      false,
      `${item.name}: a generic angle bracket became a boundary mutant`,
    );
  }

  const live = mutantsForSource("src/live.ts", "export const ok = a !== b && c >= 1;\n");
  assert.ok(live.some((mutant) => mutant.mutator === "comparison" && mutant.original === "!=="));
  assert.ok(live.some((mutant) => mutant.mutator === "boundary" && mutant.original === ">="));
});
