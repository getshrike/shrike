import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  generateMutants,
  hasTopLevelSideEffect,
  mutantsForSource,
} from "../src/index.ts";

/**
 * Mutation is a destructive transform of the analyzed tree, so generation must
 * be a pure, bounded, canonical projection of the source: every mutant points
 * at the bytes it claims to replace, no two mutants describe the same edit, and
 * a file that executes at module load is skipped unless the caller opts in.
 */

function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const STATEMENTS = [
  "const c = a === b;",
  "const d = a !== b;",
  "const e = a > b;",
  "const f = a >= b;",
  "const g = a + b;",
  "const h = a * b;",
  "if (a == b) { a = b; }",
  "if (a) { return true; }",
  "if (!a) { return false; }",
  "const label = \"text\";",
  "const optional = a?.b;",
  "const keys = a?.[b];",
  "return a;",
  "return \"value\";",
];

const ORDER = ["comparison", "boundary", "arithmetic", "boolean", "optional-chain", "remove-call", "return-value", "string-literal"];

function sourceFor(seed) {
  const random = generator(seed);
  const count = 2 + Math.floor(random() * 6);
  const lines = [];
  for (let index = 0; index < count; index += 1) {
    lines.push(`  ${STATEMENTS[Math.floor(random() * STATEMENTS.length)]}`);
  }
  lines.push("  return a;");
  return `export function f${seed}(a, b) {\n${lines.join("\n")}\n}\n`;
}

function columnOf(source, start) {
  const before = source.slice(0, start);
  return start - before.lastIndexOf("\n");
}

test("generated mutants describe exact, unique, canonical edits", () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const source = sourceFor(seed);
    const mutants = mutantsForSource("src/f.ts", source);
    assert.deepEqual(mutantsForSource("src/f.ts", source), mutants, `seed ${seed}: determinism`);
    assert.ok(mutants.length > 0, `seed ${seed}: generated source must mutate`);

    const seen = new Set();
    for (const [index, mutant] of mutants.entries()) {
      assert.equal(mutant.file, "src/f.ts");
      assert.ok(ORDER.includes(mutant.mutator), `seed ${seed}: unknown mutator ${mutant.mutator}`);
      assert.equal(mutant.original, source.slice(mutant.span.start, mutant.span.end), `seed ${seed}: original bytes`);
      assert.notEqual(mutant.replacement, mutant.original, `seed ${seed}: replacement is an edit`);
      assert.equal(mutant.span.line, source.slice(0, mutant.span.start).split("\n").length, `seed ${seed}: line`);
      assert.equal(mutant.span.column, columnOf(source, mutant.span.start), `seed ${seed}: column`);
      const key = `${mutant.span.start}:${mutant.span.end}:${mutant.mutator}`;
      assert.equal(seen.has(key), false, `seed ${seed}: duplicate mutant ${key}`);
      seen.add(key);
      if (index > 0) {
        const previous = mutants[index - 1];
        assert.ok(
          previous.span.start < mutant.span.start
          || (previous.span.start === mutant.span.start && previous.mutator <= mutant.mutator),
          `seed ${seed}: mutants are not ordered`,
        );
      }
    }
  }
});

test("operator, boolean, optional-chain, and string mutants use the documented replacement", () => {
  const source = [
    "export function f(a, b) {",
    "  const x = a === b;",
    "  const y = a >= b;",
    "  const z = a + b;",
    "  const yes = true;",
    "  const optional = a?.b;",
    "  const label = \"text\";",
    "  return a;",
    "}",
  ].join("\n");
  const replacements = new Map(
    mutantsForSource("src/f.ts", source).map((mutant) => [
      `${mutant.span.start}:${mutant.span.end}:${mutant.mutator}`,
      [mutant.original, mutant.replacement],
    ]),
  );
  const values = [...replacements.values()];
  assert.ok(values.some(([original, replacement]) => original === "===" && replacement === "!=="));
  assert.ok(values.some(([original, replacement]) => original === ">=" && replacement === ">"));
  assert.ok(values.some(([original, replacement]) => original === "+" && replacement === "-"));
  assert.ok(values.some(([original, replacement]) => original === "true" && replacement === "false"));
  assert.ok(values.some(([original, replacement]) => original === "?." && replacement === "."));
  assert.ok(values.some(([original, replacement]) => original === '"text"' && replacement === '"text_mutated"'));
  assert.ok(values.some(([original, replacement]) => original === "a" && replacement === "null"));
});

test("maxMutants is a prefix bound over the canonical order", (t) => {
  const root = mkdtempSync(join(tmpdir(), "shrike-mutation-property-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"), { recursive: true });
  const source = sourceFor(99);
  writeFileSync(join(root, "src/f.ts"), source);
  const complete = generateMutants(root, ["src/f.ts"]);
  assert.ok(complete.length > 3);
  for (const limit of [1, 2, 3, complete.length - 1, complete.length, complete.length + 10]) {
    const bounded = generateMutants(root, ["src/f.ts"], { maxMutants: limit });
    assert.equal(bounded.length, Math.min(limit, complete.length));
    assert.deepEqual(bounded, complete.slice(0, Math.min(limit, complete.length)));
  }
});

test("vendor, generated, public, and side-effecting files are gated", (t) => {
  const root = mkdtempSync(join(tmpdir(), "shrike-mutation-gates-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "src"), { recursive: true });
  mkdirSync(join(root, "node_modules/pkg"), { recursive: true });
  const body = "export function f(a, b) {\n  return a === b;\n}\n";
  writeFileSync(join(root, "src/plain.ts"), body);
  writeFileSync(join(root, "src/generated.ts"), `// @generated\n${body}`);
  writeFileSync(join(root, "src/side-effect.ts"), "export const value = load() + 1;\n");
  writeFileSync(join(root, "node_modules/pkg/index.ts"), body);
  writeFileSync(join(root, "src/public.ts"), body);

  assert.equal(generateMutants(root, ["node_modules/pkg/index.ts"]).length, 0);
  assert.equal(generateMutants(root, ["src/generated.ts"]).length, 0);
  assert.equal(generateMutants(root, ["src/missing.ts"]).length, 0);
  assert.equal(generateMutants(root, ["src/side-effect.ts"]).length, 0);
  assert.ok(generateMutants(root, ["src/side-effect.ts"], { unsafe: true }).length > 0);
  assert.equal(generateMutants(root, ["src/public.ts"], { publicFiles: new Set(["src/public.ts"]) }).length, 0);
  assert.ok(generateMutants(root, ["src/public.ts"], {
    publicFiles: new Set(["src/public.ts"]),
    includePublic: true,
  }).length > 0);
  assert.ok(generateMutants(root, ["src/plain.ts"]).length > 0);
});

test("module-load side effects are classified outside function bodies", () => {
  const cases = [
    ["const value = 1;\n", false],
    ["const value = load();\n", true],
    ["\"use strict\";\n", false],
    ["export function f() { return load(); }\n", false],
    ["export class Widget { field = 1; }\n", false],
    ["export const config = { value: 1 };\n", false],
    ["console.log(\"loaded\");\n", true],
    ["export = factory();\n", true],
    ["namespace Ambient { export const value = load(); }\n", true],
    ["declare namespace Ambient { const value: number; }\n", false],
  ];
  for (const [source, expected] of cases) {
    assert.equal(hasTopLevelSideEffect(source), expected, source);
  }
});
