import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { analyzeSimilar, cosine, embed, SIMILAR_MODEL } from "../src/index.ts";

/**
 * Similarity is a review aid, so the report has one hard obligation: yielded
 * candidates must be exactly the pairs the documented model scores at or above
 * the threshold, in canonical order, capped by `maxCandidates`. These cases
 * recompute the projected pairs independently from the public embedding.
 */

function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const STATEMENTS = [
  "a = a + b;",
  "if (a) { b = 1; } else { b = 2; }",
  "for (const item of [a, b]) { b += item; }",
  "while (a > 0) { a -= 1; }",
  "switch (a) { case 1: b = 2; break; default: b = 3; }",
  "try { b = a(); } catch (error) { b = error; }",
  "b = [a, b].map((item) => item + 1);",
  "b = { a, b, nested: [a, b] };",
  "if (a && b) { a(); } else if (a || b) { b(); }",
  "b = a ? b : a;",
  "do { a -= 1; } while (a > 0);",
  "b = `${a}-${b}`;",
];

function functionCase(seed, count) {
  const random = generator(seed);
  const root = mkdtempSync(join(tmpdir(), "shrike-similar-property-"));
  mkdirSync(join(root, "src"), { recursive: true });
  const files = [];
  const symbols = [];
  const bodies = new Map();
  for (let index = 0; index < count; index += 1) {
    const lines = Array.from({ length: 2 + Math.floor(random() * 4) }, () =>
      `  ${STATEMENTS[Math.floor(random() * STATEMENTS.length)]}`);
    const body = `export function f${index}(a, b) {\n${lines.join("\n")}\n  return a;\n}\n`;
    const path = `src/f${index}.ts`;
    writeFileSync(join(root, path), body);
    files.push({ path, contentHash: `sha256:${index}` });
    symbols.push({
      key: `${path}#f${index}`,
      name: `f${index}`,
      kind: index % 3 === 0 ? "method" : "function",
      file: path,
      span: { start: 0, end: body.length },
    });
    bodies.set(path, body);
  }
  return { root, files, symbols, bodies, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function score(left, right) {
  return Math.round(cosine(embed(left), embed(right)) * 10_000) / 10_000;
}

test("at threshold zero every scored pair is reported in canonical order", async () => {
  for (let seed = 1; seed <= 12; seed += 1) {
    const count = 2 + (seed % 5);
    const { root, files, symbols, bodies, cleanup } = functionCase(seed, count);
    try {
      const report = await analyzeSimilar(root, { files, symbols }, {
        cacheDir: null,
        threshold: 0,
        maxCandidates: 200,
      });
      const expected = [];
      for (let left = 0; left < symbols.length; left += 1) {
        for (let right = left + 1; right < symbols.length; right += 1) {
          expected.push({
            a: symbols[left].key,
            b: symbols[right].key,
            score: score(bodies.get(symbols[left].file), bodies.get(symbols[right].file)),
            disclaimer: "candidate, not proof; review both functions",
          });
        }
      }
      expected.sort((left, right) =>
        right.score - left.score
        || (left.a < right.a ? -1 : left.a > right.a ? 1 : 0)
        || (left.b < right.b ? -1 : left.b > right.b ? 1 : 0));
      assert.deepEqual(report.candidates, expected, `seed ${seed}`);
      assert.equal(report.threshold, 0);
      assert.equal(report.model, SIMILAR_MODEL);
      assert.match(report.inputHash, /^sha256:[0-9a-f]{64}$/);
    } finally {
      cleanup();
    }
  }
});

test("thresholds, caps, and disclaimers are exact projections", async () => {
  for (let seed = 1; seed <= 12; seed += 1) {
    const { root, files, symbols, bodies, cleanup } = functionCase(seed + 100, 6);
    try {
      for (const threshold of [0.15, 0.5, 0.85, 0.99, 1]) {
        for (const maxCandidates of [1, 3, 200]) {
          const report = await analyzeSimilar(root, { files, symbols }, {
            cacheDir: null,
            threshold,
            maxCandidates,
          });
          assert.ok(report.candidates.length <= maxCandidates, `seed ${seed} cap`);
          for (const candidate of report.candidates) {
            assert.notEqual(candidate.a, candidate.b);
            assert.ok(candidate.a < candidate.b, "pairs are key ordered");
            assert.ok(candidate.score >= threshold, `${candidate.score} < ${threshold}`);
            assert.ok(candidate.score <= 1);
            assert.equal(candidate.disclaimer, "candidate, not proof; review both functions");
            const expected = score(bodies.get(candidate.a.split("#")[0]), bodies.get(candidate.b.split("#")[0]));
            assert.equal(candidate.score, expected, "score is the rounded model cosine");
          }
          for (let index = 1; index < report.candidates.length; index += 1) {
            const previous = report.candidates[index - 1];
            const current = report.candidates[index];
            assert.ok(
              previous.score > current.score
              || (previous.score === current.score && previous.a < current.a)
              || (previous.score === current.score && previous.a === current.a && previous.b < current.b),
              `seed ${seed}: candidates are not canonically ordered`,
            );
          }
        }
      }
    } finally {
      cleanup();
    }
  }
});

test("maxCandidates truncates and records exactly one diagnostic", async () => {
  const { root, files, symbols, cleanup } = functionCase(7, 8);
  try {
    const report = await analyzeSimilar(root, { files, symbols }, {
      cacheDir: null,
      threshold: 0,
      maxCandidates: 5,
    });
    assert.equal(report.candidates.length, 5);
    assert.equal(report.diagnostics.length, 1);
    assert.equal(report.diagnostics[0].code, "candidates-truncated");
    assert.match(report.diagnostics[0].message, /^kept 5 of 28 candidates$/);

    const complete = await analyzeSimilar(root, { files, symbols }, {
      cacheDir: null,
      threshold: 0,
      maxCandidates: 28,
    });
    assert.equal(complete.candidates.length, 28);
    assert.deepEqual(complete.diagnostics, []);
  } finally {
    cleanup();
  }
});

test("non-functions and empty spans never enter the model", async () => {
  const { root, files, symbols, cleanup } = functionCase(11, 3);
  try {
    const input = {
      files,
      symbols: [
        ...symbols,
        { key: "src/data.ts#value", name: "value", kind: "variable", file: "src/data.ts", span: { start: 0, end: 5 } },
        { key: "src/data.ts#Empty", name: "Empty", kind: "function", file: "src/data.ts", span: { start: 4, end: 4 } },
      ],
    };
    writeFileSync(join(root, "src/data.ts"), "const value = 1;\n");
    const report = await analyzeSimilar(root, input, { cacheDir: null, threshold: 0 });
    assert.equal(report.candidates.length, 3);
    assert.ok(report.candidates.every((candidate) =>
      !candidate.a.includes("src/data.ts") && !candidate.b.includes("src/data.ts")));
  } finally {
    cleanup();
  }
});

test("input hash and candidates depend only on the structural bodies", async () => {
  const { root, files, symbols, cleanup } = functionCase(13, 3);
  try {
    const first = await analyzeSimilar(root, { files, symbols }, { cacheDir: null, threshold: 0 });
    const changedHashes = files.map((file, index) => ({ ...file, contentHash: `sha256:other-${index}` }));
    const second = await analyzeSimilar(root, { files: changedHashes, symbols }, { cacheDir: null, threshold: 0 });
    assert.equal(second.inputHash, first.inputHash);
    assert.deepEqual(second.candidates, first.candidates);

    const path = join(root, symbols[0].file);
    const changedBody = readFileSync(path, "utf8").replace("return a;", "if (a) { return b; }");
    writeFileSync(path, changedBody);
    const changedSymbols = symbols.map((symbol, index) => index === 0
      ? { ...symbol, span: { start: 0, end: changedBody.length } }
      : symbol);
    const third = await analyzeSimilar(root, { files, symbols: changedSymbols }, { cacheDir: null, threshold: 0 });
    assert.notEqual(third.inputHash, first.inputHash);
    assert.notDeepEqual(third.candidates, first.candidates);
  } finally {
    cleanup();
  }
});

test("a cached run matches an uncached run", async () => {
  const { root, files, symbols, cleanup } = functionCase(17, 4);
  try {
    const input = { files, symbols };
    const first = await analyzeSimilar(root, input, { cacheDir: null, threshold: 0.3 });
    const cached = await analyzeSimilar(root, input, { cacheDir: ".shrike/cache/similar", threshold: 0.3 });
    const again = await analyzeSimilar(root, input, { cacheDir: ".shrike/cache/similar", threshold: 0.3 });
    assert.deepEqual(cached, first);
    assert.deepEqual(again, first);
  } finally {
    cleanup();
  }
});
