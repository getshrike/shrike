#!/usr/bin/env node
/** Gate: deterministic corpus, label invariants, scoring correctness, result shape. */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { generate, generateClean, fileDigest } from "./lib/generate.mjs";
import { scoreCorpus, filterTruth, importerMap } from "./lib/score.mjs";
import { median, percentile, medianCI, pairedRatioCI } from "./lib/stats.mjs";

const work = mkdtempSync(join(existsSync("/tmp/opencode") ? "/tmp/opencode" : tmpdir(), "shrike-bench-verify-"));
let checks = 0;
function check(name, fn) {
  fn();
  checks += 1;
  console.log(`ok ${name}`);
}

try {
  // 1. Deterministic generation --------------------------------------------
  check("corpus generation is byte-identical for the same seed", () => {
    const first = generate({ out: join(work, "a"), seed: 42, files: 80 });
    const second = generate({ out: join(work, "b"), seed: 42, files: 80 });
    assert.equal(fileDigest(first.target), fileDigest(second.target));
  });

  check("zero-control generation is byte-identical for the same seed", () => {
    const first = generateClean({ out: join(work, "clean-a"), seed: 42, files: 40 });
    const second = generateClean({ out: join(work, "clean-b"), seed: 42, files: 40 });
    assert.equal(fileDigest(first.target), fileDigest(second.target));
  });

  check("different seeds produce different corpora", () => {
    const first = generate({ out: join(work, "seed-1"), seed: 1, files: 80 });
    const second = generate({ out: join(work, "seed-2"), seed: 2, files: 80 });
    assert.notEqual(fileDigest(first.target), fileDigest(second.target));
  });

  // 2. Label invariants -----------------------------------------------------
  const corpus = join(work, "labels");
  generate({ out: corpus, seed: 42, files: 120 });
  const truth = JSON.parse(readFileSync(join(corpus, "truth.json"), "utf8"));
  check("labels have unique non-empty keys and known cases", () => {
    const keys = truth.items.map((item) => item.key);
    assert.equal(new Set(keys).size, keys.length);
    assert.ok(keys.every((key) => typeof key === "string" && key.length > 0));
    const cases = new Set(truth.cases.map((entry) => entry.id));
    assert.ok(truth.items.every((item) => cases.has(item.case)));
    assert.ok(truth.items.every((item) => ["symbol", "file", "dep"].includes(item.unit)));
    assert.ok(truth.items.every((item) => ["dead", "live"].includes(item.label)));
  });
  check("labeled corpus has both dead and live items across units", () => {
    assert.ok(truth.items.some((item) => item.label === "dead"));
    assert.ok(truth.items.some((item) => item.label === "live"));
    for (const unit of ["symbol", "file", "dep"]) {
      assert.ok(truth.items.some((item) => item.unit === unit), `missing ${unit} labels`);
    }
  });
  check("scope filtering keeps only reportable units", () => {
    const narrow = filterTruth(truth, ["symbol"]);
    assert.ok(narrow.items.length > 0);
    assert.ok(narrow.items.every((item) => item.unit === "symbol"));
  });

  // 3. Scoring on a hand-computed fixture ----------------------------------
  const scoring = join(work, "scoring");
  mkdirSync(join(scoring, "src"), { recursive: true });
  writeFileSync(join(scoring, "src", "a.ts"), "export const deadA = 1;\nexport const liveA = 2;\n");
  writeFileSync(join(scoring, "src", "b.ts"), "import { liveA } from \"./a.ts\";\nvoid liveA;\n");
  writeFileSync(join(scoring, "src", "c.ts"), "import \"./b.ts\";\n");
  writeFileSync(join(scoring, "src", "orphan.ts"), "export const orphan = 1;\n");
  const scoringTruth = {
    schemaVersion: "2.0",
    cases: [{ id: "unit", category: "unit", scope: ["symbol", "file"], description: "scoring self-check" }],
    items: [
      { case: "unit", unit: "symbol", key: "src/a.ts#deadA", label: "dead" },
      { case: "unit", unit: "symbol", key: "src/a.ts#liveA", label: "live" },
      { case: "unit", unit: "file", key: "src/orphan.ts", label: "dead" },
      { case: "unit", unit: "file", key: "src/b.ts", label: "live" },
    ],
  };
  check("importer scan finds static imports with explicit extensions", () => {
    const importers = importerMap(scoring);
    assert.ok((importers.get("src/a.ts") ?? new Set()).has("src/b.ts"));
    assert.ok((importers.get("src/b.ts") ?? new Set()).has("src/c.ts"));
  });
  check("scoring counts TP, FP, FN at the labeled item level", () => {
    const score = scoreCorpus(scoring, scoringTruth, {
      files: new Set(["src/orphan.ts"]),
      symbols: new Set(["src/a.ts#deadA", "src/a.ts#liveA"]),
      deps: new Set(),
      members: 0,
    });
    assert.equal(score.tp, 2);
    assert.equal(score.fp, 1);
    assert.equal(score.fn, 0);
    assert.ok(Math.abs(score.precision - 2 / 3) < 1e-9);
    assert.equal(score.recall, 1);
    assert.ok(Math.abs(score.f1 - 0.8) < 1e-9);
    assert.equal(score.casePass, 0);
  });
  check("closure allowance suppresses a transitively dead live file", () => {
    const score = scoreCorpus(scoring, scoringTruth, {
      files: new Set(["src/orphan.ts", "src/b.ts", "src/c.ts"]),
      symbols: new Set(["src/a.ts#deadA"]),
      deps: new Set(),
      members: 0,
    });
    assert.equal(score.fp, 0, "b is allowed because its only importer c is also reported");
  });
  check("an unreported dead item is a false negative", () => {
    const score = scoreCorpus(scoring, scoringTruth, {
      files: new Set(), symbols: new Set(), deps: new Set(), members: 0,
    });
    assert.equal(score.fn, 2);
    assert.equal(score.tp, 0);
  });

  // 4. Statistics -----------------------------------------------------------
  check("statistics helpers are deterministic and ordered", () => {
    const values = [1, 2, 3, 4, 5];
    assert.equal(median(values), 3);
    assert.equal(percentile(values, 0.95), 5);
    assert.deepEqual(medianCI(values, { samples: 200, seed: 1 }), medianCI(values, { samples: 200, seed: 1 }));
    assert.deepEqual(pairedRatioCI([1, 2, 3], [2, 4, 6], { samples: 200, seed: 1 }), pairedRatioCI([1, 2, 3], [2, 4, 6], { samples: 200, seed: 1 }));
    const ci = pairedRatioCI([1, 2, 3], [2, 4, 6], { samples: 500, seed: 1 });
    assert.ok(ci[0] > 1.8 && ci[1] < 2.2, `ratio CI should surround 2: ${ci}`);
  });

  // 5. Optional result-artifact shape -------------------------------------
  const artifact = process.argv[2];
  if (artifact) {
    check("result artifact has required metadata and measurements", () => {
      const result = JSON.parse(readFileSync(resolve(artifact), "utf8"));
      assert.ok(result.schemaVersion);
      assert.ok(result.environment?.host && result.environment?.commit);
      assert.ok(result.versions && Object.keys(result.versions).length > 0);
      assert.ok(result.corpus?.digest && result.corpus?.labeledItems > 0);
      if (result.accuracy) {
        for (const entry of Object.values(result.accuracy.corpus)) {
          assert.equal(typeof entry.valid, "boolean");
          if (entry.valid) assert.ok(entry.score && Number.isFinite(entry.score.f1 ?? 0));
        }
      }
      if (result.performance) {
        for (const data of Object.values(result.performance)) {
          for (const lane of ["cold", "warm"]) {
            if (!data[lane]) continue;
            for (const value of Object.values(data[lane].tools)) {
              assert.ok(value.valid + value.invalid > 0);
              assert.ok(Array.isArray(value.reasons));
            }
          }
        }
      }
    });
  }

  console.log(`\nPASS: ${checks} benchmark checks`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
