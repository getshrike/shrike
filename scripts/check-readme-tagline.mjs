#!/usr/bin/env node
/**
 * README tagline check: the opening tagline is one sentence that names both
 * supported languages, followed by one short positioning line. This pins the
 * shape the 1.5.1 copy fix established without freezing the exact words.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { root: { type: "string" } } });
const root = resolve(values.root ?? new URL("..", import.meta.url).pathname);
const readmePath = join(root, "README.md");

function fail(message) {
  console.error(`FAIL readme-tagline: ${message}`);
  process.exit(1);
}

if (!existsSync(readmePath)) fail(`missing ${readmePath}`);
const readme = readFileSync(readmePath, "utf8");
const block = readme.match(
  /<\/h1>\s*<p align="center">\s*<strong>([^<\n]+)<\/strong><br>\s*([^<\n]+)\s*<\/p>/,
);
if (!block) {
  fail("expected a centered <strong> tagline followed by one positioning line after the logo");
}

const tagline = block[1].trim();
const positioning = block[2].trim();
const sentenceEnds = tagline.match(/[.!?]/g) ?? [];
if (sentenceEnds.length !== 1 || !tagline.endsWith(".")) {
  fail(`the tagline must be exactly one sentence ending in a period: ${JSON.stringify(tagline)}`);
}
if (/\.\s/.test(tagline)) fail("the tagline must not contain a second sentence");
if (!/typescript/i.test(tagline) || !/javascript/i.test(tagline)) {
  fail("the tagline must name TypeScript and JavaScript");
}
if (tagline.length > 80) {
  fail(`the tagline must stay under 80 characters, got ${tagline.length}`);
}
if (positioning.length === 0) fail("the positioning line must not be empty");
if (positioning.length > 80) {
  fail(`the positioning line must stay under 80 characters, got ${positioning.length}`);
}
if (/<\w/.test(positioning)) fail("the positioning line must be plain text");

console.log(
  `OK: README tagline is one ${tagline.length}-character sentence with a ${positioning.length}-character positioning line`,
);
