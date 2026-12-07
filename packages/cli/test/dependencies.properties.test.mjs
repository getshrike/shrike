import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { analyzeDependencies } from "../src/dependencies.ts";

// A small deterministic PRNG keeps the generated layouts reproducible when a
// case fails. The domain is not random property testing: every seed produces
// the same workspace, and the test covers all seeds in one run.
function random(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function write(root, path, content) {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function shuffle(values, next) {
  const result = [...values];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(next() * (index + 1));
    [result[index], result[swap]] = [result[swap], result[index]];
  }
  return result;
}

function generate(seed) {
  const next = random(seed);
  const packages = [];
  const modules = [];
  const packageCount = 1 + Math.floor(next() * 3);
  for (let index = 0; index < packageCount; index += 1) {
    const directory = index === 0 ? "" : `packages/pkg${index}`;
    const scoped = next() < 0.5;
    const name = index === 0 ? "root" : scoped ? `@scope/pkg${index}` : `pkg${index}`;
    const dependencyCount = Math.floor(next() * 4);
    const dependencies = {};
    for (let dep = 0; dep < dependencyCount; dep += 1) {
      const dependency = scoped ? `@scope/dep${index}-${dep}` : `dep${index}-${dep}`;
      dependencies[dependency] = "^1.0.0";
    }
    const names = Object.keys(dependencies);
    const moduleCount = 1 + Math.floor(next() * 3);
    for (let module = 0; module < moduleCount; module += 1) {
      const specifiers = names.filter(() => next() < 0.5);
      modules.push({
        path: `${directory === "" ? "" : `${directory}/`}src/file${module}.ts`,
        specifiers,
        external: [...specifiers],
      });
    }
    packages.push({ directory, name, dependencies, manifest: { name, dependencies } });
  }
  return { packages, modules };
}

function snapshotOf(modules, next) {
  const files = modules.map((module) => ({ path: module.path }));
  return {
    files: next === undefined ? files : shuffle(files, next),
    modules: next === undefined ? modules : shuffle(modules, next),
  };
}

test("generated workspaces keep unused dependencies in their own package", (t) => {
  for (let seed = 0; seed < 96; seed += 1) {
    const root = mkdtempSync(join(tmpdir(), "shrike-deps-property-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const { packages, modules } = generate(seed);
    for (const pkg of packages) {
      const path = pkg.directory === "" ? "package.json" : `${pkg.directory}/package.json`;
      write(root, path, `${JSON.stringify(pkg.manifest, null, 2)}\n`);
    }

    const report = analyzeDependencies(root, snapshotOf(modules));
    const byDirectory = new Map(report.packages.map((pkg) => [pkg.directory, pkg]));
    const declared = new Map(packages.map((pkg) => [pkg.directory, pkg.dependencies]));

    const nested = packages.map((pkg) => pkg.directory).filter(Boolean);
    const ownerOf = (path) =>
      nested
        .filter((directory) => path === directory || path.startsWith(`${directory}/`))
        .sort((left, right) => right.length - left.length)[0] ?? "";
    for (const pkg of packages) {
      const imported = new Set(
        modules
          .filter((module) => ownerOf(module.path) === pkg.directory)
          .flatMap((module) => module.specifiers),
      );
      const expected = Object.keys(pkg.dependencies)
        .filter((dependency) => !imported.has(dependency))
        .sort();
      const actual = (byDirectory.get(pkg.directory)?.unused ?? [])
        .map((entry) => entry.name)
        .sort();
      assert.deepEqual(actual, expected, `seed ${seed} ${pkg.name}`);
    }

    for (const pkg of report.packages) {
      const names = pkg.unused.map((entry) => entry.name);
      assert.equal(new Set(names).size, names.length, `seed ${seed} duplicate unused entry`);
      for (const entry of pkg.unused) {
        assert.ok(declared.get(pkg.directory)?.[entry.name], `seed ${seed} undeclared ${entry.name}`);
      }
    }

    // Shuffling the evidence must not change a single report byte: ownership
    // is bucketed by path, not by input order.
    const again = analyzeDependencies(root, snapshotOf(modules, random(seed + 1)));
    assert.equal(JSON.stringify(again), JSON.stringify(report), `seed ${seed} order sensitivity`);
  }
});
