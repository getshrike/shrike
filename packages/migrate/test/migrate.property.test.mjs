import test from "node:test";
import assert from "node:assert/strict";

import { diffConfig, parseJsonc, renderConfig } from "../src/index.ts";

/**
 * The migration reader is a small, explicit JSONC grammar. Its contract is that
 * comments and trailing commas are the only accepted extensions: stripping them
 * must reproduce exactly the JSON value, including strings that look like
 * comments. The config renderer and diff are deterministic projections too.
 */

function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

const TRICKY = [
  "plain",
  "http://example.com/*not-a-comment*/",
  "line//still text",
  "comma,}bracket,]",
  "quote\"and\\backslash",
  "unicode-\u00e9-\u2603",
  "",
];

function valueFor(random, depth = 0) {
  const choice = Math.floor(random() * (depth > 2 ? 5 : 7));
  if (choice === 0) return null;
  if (choice === 1) return random() < 0.5;
  if (choice === 2) return Math.floor(random() * 200) - 100;
  if (choice === 3 || choice === 4) {
    return TRICKY[Math.floor(random() * TRICKY.length)] + (random() < 0.5 ? String(Math.floor(random() * 90)) : "");
  }
  if (choice === 5) {
    return Array.from({ length: Math.floor(random() * 4) }, () => valueFor(random, depth + 1));
  }
  return Object.fromEntries(
    Array.from({ length: Math.floor(random() * 4) }, (_, index) =>
      [`k${index}`, valueFor(random, depth + 1)]),
  );
}

function jsoncFor(value, random) {
  const lines = JSON.stringify(value, null, 2).split("\n");
  for (let index = 1; index < lines.length; index += 1) {
    const closing = lines[index].trim();
    if (closing !== "}" && closing !== "]") continue;
    const previous = lines[index - 1].trimEnd();
    if (!previous.endsWith(",") && !previous.endsWith("{") && !previous.endsWith("[")) {
      lines[index - 1] = `${previous},`;
    }
  }
  return lines.map((line) => {
    const comment = random() < 0.3 ? " // inspected" : "";
    const block = random() < 0.2 ? "/* note */ " : "";
    return `${block}${line}${comment}`;
  }).join("\n");
}

test("JSONC accepts comments and trailing commas without changing the value", () => {
  for (let seed = 1; seed <= 60; seed += 1) {
    const random = generator(seed);
    const value = valueFor(random);
    const json = JSON.stringify(value);
    assert.deepEqual(parseJsonc(json), value, `seed ${seed}: plain JSON`);
    assert.deepEqual(parseJsonc(jsoncFor(value, random)), value, `seed ${seed}: commented JSONC`);
    assert.deepEqual(parseJsonc(jsoncFor(value, random)), value, `seed ${seed}: deterministic`);
  }
});

test("comment markers inside strings are data, not syntax", () => {
  const value = {
    url: "https://example.com/a//b",
    block: "a/*b*/c",
    comma: ",}",
    quote: "a\"b\\c",
  };
  const jsonc = `{
    // leading comment
    "url": "https://example.com/a//b", /* inline */
    "block": "a/*b*/c",
    "comma": ",}",
    "quote": "a\\"b\\\\c",
  }`;
  assert.deepEqual(parseJsonc(jsonc), value);
});

test("comments, trailing commas, and JavaScript literals are the only boundary", () => {
  for (const invalid of [
    "{ a: 1 }",
    "{ 'a': 1 }",
    "{ \"a\": 1,, }",
    "{ \"a\": \"unterminated }",
    "/* unterminated",
    "[1, 2,] trailing",
  ]) {
    assert.throws(() => parseJsonc(invalid), SyntaxError, invalid);
  }
});

test("renderConfig emits a fixed key order and a parseable patch", () => {
  const keys = ["include", "ignore", "tsconfig", "ignoreDependencies", "publicApi", "entryAdapters", "analysis"];
  for (let seed = 1; seed <= 24; seed += 1) {
    const random = generator(seed + 100);
    const patch = {};
    for (const key of keys) {
      if (random() < 0.5) continue;
      patch[key] = key === "analysis"
        ? { production: random() < 0.5, strict: random() < 0.5 }
        : [key, `${seed}`];
    }
    const first = renderConfig(patch);
    assert.equal(renderConfig(patch), first, `seed ${seed}: deterministic`);
    assert.match(first, /^import type \{ ShrikeConfig \} from "getshrike\/config";\n/);
    const start = first.indexOf(" = ") + 3;
    const end = first.lastIndexOf(";\n\nexport default config;");
    assert.ok(start > 3 && end > start);
    const parsed = JSON.parse(first.slice(start, end));
    assert.deepEqual(Object.keys(parsed), keys.filter((key) => key in patch), `seed ${seed}: key order`);
    assert.deepEqual(parsed, Object.fromEntries(keys.filter((key) => key in patch).map((key) => [key, patch[key]])));
  }
});

test("diffConfig keeps exactly the changed middle", () => {
  for (let seed = 1; seed <= 40; seed += 1) {
    const random = generator(seed + 200);
    const prefix = Array.from({ length: Math.floor(random() * 4) }, (_, index) => `common-${seed}-${index}`);
    const suffix = Array.from({ length: Math.floor(random() * 4) }, (_, index) => `tail-${seed}-${index}`);
    const beforeMiddle = Array.from({ length: Math.floor(random() * 3) }, (_, index) => `before-${seed}-${index}`);
    const afterMiddle = Array.from({ length: Math.floor(random() * 3) }, (_, index) => `after-${seed}-${index}`);
    const before = [...prefix, ...beforeMiddle, ...suffix].join("\n") + "\n";
    const after = [...prefix, ...afterMiddle, ...suffix].join("\n") + "\n";
    const diff = diffConfig(before, after);
    if (beforeMiddle.length === 0 && afterMiddle.length === 0) {
      assert.equal(diff, "", `seed ${seed}: identical middle`);
      continue;
    }
    const lines = diff.trimEnd().split("\n");
    assert.equal(lines[0], "--- shrike.config.ts");
    assert.equal(lines[1], "+++ shrike.config.ts");
    assert.equal(lines[2], "@@");
    assert.deepEqual(lines.slice(3), [
      ...beforeMiddle.map((line) => `-${line}`),
      ...afterMiddle.map((line) => `+${line}`),
    ], `seed ${seed}`);
    assert.equal(diffConfig(null, after).startsWith("--- /dev/null\n"), true);
  }
});
