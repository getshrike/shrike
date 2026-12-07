import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { analyzeTypeAware } from "../src/index.ts";

/**
 * Type-aware confirmation is advisory evidence, so its report must be a total,
 * canonical projection of the candidate list: exactly one record per candidate,
 * statuses and summaries included, and no candidate silently dropped when the
 * oracle errors. These generated cases check the projection, the fallback
 * paths, and the cache boundary.
 */

function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function workspace(t, files) {
  const root = mkdtempSync(join(tmpdir(), "shrike-type-aware-property-"));
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      strict: true,
      noEmit: true,
      skipLibCheck: true,
      module: "NodeNext",
      moduleResolution: "NodeNext",
      target: "ES2022",
    },
    include: ["src/**/*.ts"],
  }));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function snapshot(files, graphHash = "blake3:property") {
  return { graphHash, files: files.map((path) => ({ path })) };
}

function counts(records) {
  return {
    confirmedDead: records.filter((record) => record.status === "confirmed-dead").length,
    confirmedLive: records.filter((record) => record.status === "confirmed-live").length,
    unknown: records.filter((record) => record.status === "unknown").length,
  };
}

test("every candidate gets exactly one record in canonical order", async (t) => {
  for (let seed = 1; seed <= 10; seed += 1) {
    const random = generator(seed);
    const count = 1 + Math.floor(random() * 5);
    const functions = Array.from({ length: count }, (_, index) => `f${index}`);
    const used = new Set(functions.filter(() => random() < 0.5));
    const declarations = functions
      .map((name) => `export function ${name}() { return 1; }`)
      .join("\n");
    const uses = used.size === 0
      ? "export const none = 0;\n"
      : `${[...used].map((name) => `import { ${name} } from "./a.js";`).join("\n")}\n`
        + `export const values = [${[...used].map((name) => `${name}()`).join(", ")}];\n`;
    const root = workspace(t, {
      "src/a.ts": `${declarations}\n`,
      "src/use.ts": uses,
      "src/types.d.ts": "export declare const Declared: number;\n",
    });
    const candidates = [
      ...functions.map((name) => ({ candidate: `src/a.ts#${name}`, file: "src/a.ts", name })),
      { candidate: "src/a.ts#module", file: "src/a.ts", name: "__module__" },
      { candidate: "src/a.ts#empty", file: "src/a.ts", name: "" },
      { candidate: "src/types.d.ts#Declared", file: "src/types.d.ts", name: "Declared" },
      { candidate: "src/a.ts#invalid", file: "src/a.ts", name: "f0", byteOffset: 10_000 },
    ];
    for (let index = candidates.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(random() * (index + 1));
      [candidates[index], candidates[swap]] = [candidates[swap], candidates[index]];
    }

    const report = await analyzeTypeAware(root, snapshot(["src/a.ts", "src/use.ts", "src/types.d.ts"]), candidates);
    const again = await analyzeTypeAware(root, snapshot(["src/a.ts", "src/use.ts", "src/types.d.ts"]), candidates);
    assert.deepEqual(report, again, `seed ${seed}: deterministic`);
    assert.equal(report.candidates.length, candidates.length, `seed ${seed}: one record per candidate`);
    assert.deepEqual(
      report.candidates.map((record) => record.candidate),
      [...candidates.map((candidate) => candidate.candidate)].sort(),
      `seed ${seed}: canonical order`,
    );
    assert.deepEqual(report.summary, counts(report.candidates), `seed ${seed}: summary`);

    const records = new Map(report.candidates.map((record) => [record.candidate, record]));
    for (const name of functions) {
      assert.equal(
        records.get(`src/a.ts#${name}`).status,
        used.has(name) ? "confirmed-live" : "confirmed-dead",
        `seed ${seed}: ${name}`,
      );
    }
    assert.deepEqual(records.get("src/a.ts#module"), {
      candidate: "src/a.ts#module",
      status: "unknown",
      reason: "module record",
    });
    assert.deepEqual(records.get("src/a.ts#empty"), {
      candidate: "src/a.ts#empty",
      status: "unknown",
      reason: "module record",
    });
    assert.deepEqual(records.get("src/types.d.ts#Declared"), {
      candidate: "src/types.d.ts#Declared",
      status: "confirmed-live",
      reason: "declaration file",
    });
    assert.equal(records.get("src/a.ts#invalid").status, "unknown");
    assert.match(records.get("src/a.ts#invalid").reason, /declaration-not-found/);
    assert.equal(report.graphHash, "blake3:property");
    assert.match(report.programHash, /^sha256:[0-9a-f]{64}$/);
    assert.equal(typeof report.tsVersion, "string");
    assert.ok(report.tsVersion.length > 0);
  }
});

test("program limits and compiler errors turn every candidate unknown", async (t) => {
  const root = workspace(t, {
    "src/a.ts": "export function f() { return 1; }\n",
    "src/b.ts": "export const value: number = \"text\";\n",
  });
  const candidates = [{ candidate: "src/a.ts#f", file: "src/a.ts", name: "f" }];
  const limited = await analyzeTypeAware(root, snapshot(["src/a.ts", "src/b.ts"]), candidates, {
    maxProgramFiles: 1,
  });
  assert.equal(limited.candidates[0].status, "unknown");
  assert.match(limited.candidates[0].reason, /^program-too-large:/);
  assert.deepEqual(limited.summary, { confirmedDead: 0, confirmedLive: 0, unknown: 1 });

  const failed = await analyzeTypeAware(root, snapshot(["src/a.ts", "src/b.ts"]), candidates);
  assert.equal(failed.candidates[0].status, "unknown");
  assert.match(failed.candidates[0].reason, /compiler-error/);
  assert.deepEqual(failed.summary, { confirmedDead: 0, confirmedLive: 0, unknown: 1 });
});

test("cache reuse and corrupt-cache rebuild preserve the report", async (t) => {
  const root = workspace(t, {
    "src/a.ts": "export function unused() { return 1; }\n",
  });
  const candidates = [{ candidate: "src/a.ts#unused", file: "src/a.ts", name: "unused" }];
  const cacheDir = ".shrike/cache";
  const first = await analyzeTypeAware(root, snapshot(["src/a.ts"]), candidates, { cacheDir });
  const second = await analyzeTypeAware(root, snapshot(["src/a.ts"]), candidates, { cacheDir });
  assert.deepEqual(second, first);

  const directory = join(root, cacheDir, "type-aware");
  const entries = readdirSync(directory);
  assert.equal(entries.length, 1);
  writeFileSync(join(directory, entries[0]), "{broken\n");
  const rebuilt = await analyzeTypeAware(root, snapshot(["src/a.ts"]), candidates, { cacheDir });
  assert.deepEqual(rebuilt, first);
});

test("the program hash ignores the checkout directory", async (t) => {
  const files = { "src/a.ts": "export function unused() { return 1; }\n" };
  const candidates = [{ candidate: "src/a.ts#unused", file: "src/a.ts", name: "unused" }];
  const first = await analyzeTypeAware(workspace(t, files), snapshot(["src/a.ts"]), candidates);
  const second = await analyzeTypeAware(workspace(t, files), snapshot(["src/a.ts"]), candidates);
  assert.equal(first.programHash, second.programHash);
  assert.deepEqual(first.candidates, second.candidates);
});
