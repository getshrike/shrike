import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { analyzeSurface } from "../src/index.ts";

/**
 * The surface search is deliberately one-sided: a key is reported only when
 * every visible access is static, and any dynamic access withdraws the whole
 * family with a blocker. These generated cases pin the projection (candidates,
 * blockers, summary, order) and the cache contract without assuming any
 * particular detector precision beyond that safety property.
 */

function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "shrike-surface-property-"));
  mkdirSync(join(root, "src"), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const STATIC_FORMS = [
  (name) => `process.env.${name}`,
  (name) => `Bun.env.${name}`,
  (name) => `import.meta.env.${name}`,
  (name) => `process.env[${JSON.stringify(name)}]`,
  (name) => `Deno.env.get(${JSON.stringify(name)})`,
];

const DYNAMIC_FORMS = [
  "process.env[key]",
  "Deno.env.get(key)",
  "process.env",
  "import.meta.env",
];

function surfaceSnapshot(graphHash = "blake3:property") {
  return { graphHash, files: [{ path: "src/app.ts" }] };
}

test("env candidates are exactly the statically unread declarations", (t) => {
  for (let seed = 1; seed <= 32; seed += 1) {
    const random = generator(seed);
    const root = workspace(t);
    const declarations = Array.from(
      { length: 1 + Math.floor(random() * 6) },
      (_, index) => `SHRIKE_${seed}_${index}`,
    );
    const envPath = join(root, ".env");
    writeFileSync(envPath, declarations.map((name, index) => `${index % 3 === 0 ? "export " : ""}${name}=value`).join("\n"));

    const used = new Set();
    const lines = [];
    for (const name of declarations) {
      if (random() < 0.5) {
        used.add(name);
        lines.push(`export const read_${name} = ${STATIC_FORMS[Math.floor(random() * STATIC_FORMS.length)](name)};`);
      }
    }
    const dynamic = random() < 0.25;
    if (dynamic) lines.push(`export const dynamic = ${DYNAMIC_FORMS[Math.floor(random() * DYNAMIC_FORMS.length)]};`);
    writeFileSync(join(root, "src/app.ts"), `${lines.join("\n")}\n`);

    const report = analyzeSurface(root, surfaceSnapshot(), { env: true });
    const again = analyzeSurface(root, surfaceSnapshot(), { env: true });
    assert.deepEqual(report, again, `seed ${seed}: deterministic`);

    if (dynamic) {
      assert.deepEqual(report.candidates, [], `seed ${seed}: dynamic access must withdraw candidates`);
      assert.equal(report.blockers.length, 1, `seed ${seed}: one blocker per dynamic file`);
      assert.deepEqual(report.blockers[0], {
        kind: "env-dynamic-access",
        file: "src/app.ts",
        reason: "env is read dynamically; static reference search cannot decide the declared names",
      });
      assert.deepEqual(report.summary, { env: 0, i18n: 0, config: 0, assets: 0, blockers: 1 });
      continue;
    }

    const expected = declarations
      .filter((name) => !used.has(name))
      .map((name) => ({
        kind: "unused-env-var",
        file: ".env",
        key: name,
        line: declarations.indexOf(name) + 1,
        lines: 1,
      }))
      .sort((left, right) =>
        (left.file < right.file ? -1 : left.file > right.file ? 1 : 0)
        || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
    assert.deepEqual(
      report.candidates.map(({ detail, ...candidate }) => {
        assert.match(detail, /no analyzed file reads/);
        return candidate;
      }),
      expected,
      `seed ${seed}: candidates`,
    );
    assert.deepEqual(report.blockers, [], `seed ${seed}: no blockers`);
    assert.deepEqual(report.summary, {
      env: expected.length,
      i18n: 0,
      config: 0,
      assets: 0,
      blockers: 0,
    });
  }
});

test("every env file contributes declarations with its own line numbers", (t) => {
  const root = workspace(t);
  writeFileSync(join(root, ".env"), "FIRST=1\nSECOND=2\n");
  writeFileSync(join(root, ".env.production"), "\nTHIRD=3\nFOURTH=4\n");
  writeFileSync(join(root, "src/app.ts"), "export const env = process.env.first;\n");
  const report = analyzeSurface(root, surfaceSnapshot(), { env: true });
  assert.deepEqual(report.candidates.map((candidate) => [
    candidate.file,
    candidate.key,
    candidate.line,
  ]), [
    [".env", "FIRST", 1],
    [".env", "SECOND", 2],
    [".env.production", "FOURTH", 3],
    [".env.production", "THIRD", 2],
  ]);
  assert.deepEqual(report.summary, { env: 4, i18n: 0, config: 0, assets: 0, blockers: 0 });
});

test("families are opt-in and disabled families contribute nothing", (t) => {
  const root = workspace(t);
  writeFileSync(join(root, ".env"), "UNUSED=1\n");
  writeFileSync(join(root, "src/app.ts"), "export const value = 1;\n");
  assert.deepEqual(analyzeSurface(root, surfaceSnapshot()), {
    candidates: [],
    blockers: [],
    summary: { env: 0, i18n: 0, config: 0, assets: 0, blockers: 0 },
  });
  assert.equal(analyzeSurface(root, surfaceSnapshot(), { env: true }).candidates.length, 1);
});

test("surface cache round-trips and invalidates on content", (t) => {
  const root = workspace(t);
  const cacheDir = join(root, ".shrike", "cache");
  writeFileSync(join(root, ".env"), "UNUSED=1\n");
  writeFileSync(join(root, "src/app.ts"), "export const value = 1;\n");
  const first = analyzeSurface(root, surfaceSnapshot(), { env: true, cacheDir });
  assert.equal(first.candidates.length, 1);

  const cached = analyzeSurface(root, surfaceSnapshot(), { env: true, cacheDir });
  assert.deepEqual(cached, first);

  writeFileSync(join(root, "src/app.ts"), "export const value = process.env.UNUSED;\n");
  const invalidated = analyzeSurface(root, surfaceSnapshot(), { env: true, cacheDir });
  assert.deepEqual(invalidated.candidates, []);
  assert.deepEqual(invalidated.blockers, []);

  writeFileSync(join(root, ".env"), "UNUSED=1\nALSO_UNUSED=2\n");
  const extended = analyzeSurface(root, surfaceSnapshot(), { env: true, cacheDir });
  assert.deepEqual(extended.candidates.map((candidate) => candidate.key), ["ALSO_UNUSED"]);

  const directory = join(cacheDir, "analyses", "surface");
  for (const entry of readdirSync(directory)) {
    writeFileSync(join(directory, entry), "{broken\n");
  }
  const rebuilt = analyzeSurface(root, surfaceSnapshot(), { env: true, cacheDir });
  assert.deepEqual(rebuilt, extended);
});
