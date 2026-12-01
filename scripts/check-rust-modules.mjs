#!/usr/bin/env node
/** Fail on Rust source files under a crate's `src/` that no `mod` reaches. */
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(new URL("..", import.meta.url).pathname);
const crateRoot = join(root, "crates");

/** Strip comments so `mod` examples in docs cannot register as declarations. */
function stripComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
}

function walkRust(directory) {
  const files = [];
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) {
      files.push(...walkRust(path));
    } else if (name.endsWith(".rs")) {
      files.push(path);
    }
  }
  return files;
}

/**
 * All source files reachable from `lib.rs`/`main.rs` through `mod name;`.
 * `#[path]` and `include!` are rejected rather than guessed at: a gate that
 * silently misses them is worse than one that asks for an explicit extension.
 */
export function orphanFailures(srcDir) {
  const failures = [];
  const all = walkRust(srcDir).sort();
  const known = new Set(all);
  const roots = all.filter((path) => {
    const name = path.slice(srcDir.length + 1);
    return name === "lib.rs" || name === "main.rs" || (name.startsWith(`bin${sep}`) && name.endsWith(".rs"));
  });
  if (roots.length === 0) return [`${srcDir}: no lib.rs or main.rs`];

  const reachable = new Set();
  const queue = [...roots];
  while (queue.length > 0) {
    const file = queue.shift();
    if (reachable.has(file)) continue;
    reachable.add(file);
    const source = readFileSync(file, "utf8");
    if (/#\[\s*path\s*=/.test(source)) {
      failures.push(`${relative(srcDir, file)}: #[path] needs explicit gate support`);
    }
    if (/include\s*!/.test(stripComments(source))) {
      failures.push(`${relative(srcDir, file)}: include! needs explicit gate support`);
    }
    const base = file.slice(0, -".rs".length);
    const directory = base.endsWith(`${sep}mod`) || base.endsWith(`${sep}lib`) || base.endsWith(`${sep}main`)
      ? dirname(file)
      : base;
    const declarations = [...stripComments(source).matchAll(/^\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_][A-Za-z0-9_]*)\s*;/gm)]
      .map((match) => match[1])
      .sort();
    for (const name of declarations) {
      const asFile = join(directory, `${name}.rs`);
      const asDir = join(directory, name, "mod.rs");
      const candidates = [asFile, asDir].filter((candidate) => known.has(candidate));
      if (candidates.length === 0) {
        failures.push(`${relative(srcDir, file)}: mod ${name}; has no source file`);
      } else {
        if (candidates.length > 1) {
          failures.push(`${relative(srcDir, file)}: mod ${name}; is ambiguous`);
        }
        queue.push(...candidates);
      }
    }
  }

  for (const file of all) {
    if (!reachable.has(file)) failures.push(`orphan: ${relative(srcDir, file)}`);
  }
  return failures.sort();
}

function selfTest() {
  const failures = [];
  const temp = mkdtempSync(join(tmpdir(), "shrike-rust-modules-selftest-"));
  try {
    const make = (name, files) => {
      const src = join(temp, name, "src");
      mkdirSync(src, { recursive: true });
      for (const [path, content] of Object.entries(files)) {
        const destination = join(src, path);
        mkdirSync(dirname(destination), { recursive: true });
        writeFileSync(destination, content, "utf8");
      }
      return src;
    };
    const real = orphanFailures(join(root, "crates", "shrike-graph", "src"));
    if (real.length > 0) failures.push(`self-test: the real crate has orphans: ${real[0]}`);

    const orphan = make("orphan", { "lib.rs": "pub fn live() {}\n", "orphan.rs": "pub fn dead() {}\n" });
    if (!orphanFailures(orphan).some((message) => message.includes("orphan: orphan.rs"))) {
      failures.push("self-test: an undeclared source file was accepted");
    }

    const missing = make("missing", { "lib.rs": "mod declared;\n" });
    if (!orphanFailures(missing).some((message) => message.includes("mod declared;"))) {
      failures.push("self-test: a declaration without a source file was accepted");
    }

    const nested = make("nested", {
      "lib.rs": "mod outer;\n",
      "outer.rs": "#[cfg(test)] mod tests {}\nmod inner;\n",
      "outer/inner.rs": "pub fn live() {}\n",
      "outer/tests.rs": "pub fn dead() {}\n",
    });
    if (!orphanFailures(nested).some((message) => message.includes("outer/tests.rs"))) {
      failures.push("self-test: an undeclared test file was accepted");
    }
    if (orphanFailures(nested).some((message) => message.includes("outer/inner.rs"))) {
      failures.push("self-test: a reachable nested module was reported as an orphan");
    }

    const pathAttr = make("path-attr", {
      "lib.rs": '#[path = "elsewhere.rs"] mod special;\n',
      "elsewhere.rs": "pub fn live() {}\n",
    });
    if (!orphanFailures(pathAttr).some((message) => message.includes("#[path]"))) {
      failures.push("self-test: #[path] was accepted silently");
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  return failures;
}

function check() {
  const selfTestOnly = process.argv.includes("--self-test");
  const failures = [...selfTest()];
  if (!selfTestOnly) {
    for (const crate of readdirSync(crateRoot).sort()) {
      const src = join(crateRoot, crate, "src");
      if (!statSync(src).isDirectory()) continue;
      for (const message of orphanFailures(src)) failures.push(`${crate}/${message}`);
    }
  }
  if (failures.length > 0) {
    for (const failure of failures) console.error(`FAIL ${failure}`);
    process.exit(1);
  }
  console.log("OK: every Rust src/ file is reachable from a crate root; orphan gate self-tests pass");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) check();
