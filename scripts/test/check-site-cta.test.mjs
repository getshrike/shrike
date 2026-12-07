import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const script = join(root, "scripts", "check-site-cta.mjs");
const realComponent = readFileSync(
  join(root, "apps", "site", "src", "components", "CtaSection.astro"),
  "utf8",
);

/** A minimal JPEG containing only the frame header the checker reads. */
function jpeg(width, height) {
  const frame = Buffer.alloc(19);
  frame.writeUInt16BE(0xffc0, 0);
  frame.writeUInt16BE(17, 2);
  frame.writeUInt8(8, 4);
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  frame.writeUInt8(3, 9);
  for (let index = 0; index < 3; index += 1) {
    frame.writeUInt8(index + 1, 10 + index * 3);
    frame.writeUInt8(0x11, 11 + index * 3);
    frame.writeUInt8(0, 12 + index * 3);
  }
  return Buffer.concat([Buffer.from([0xff, 0xd8]), frame, Buffer.from([0xff, 0xd9])]);
}

function layout(component = realComponent, mobile = [1496, 1688], desktop = [3000, 1008]) {
  const directory = mkdtempSync(join(tmpdir(), "shrike-site-cta-"));
  const components = join(directory, "apps", "site", "src", "components");
  const images = join(directory, "apps", "site", "src", "assets", "images");
  mkdirSync(components, { recursive: true });
  mkdirSync(images, { recursive: true });
  writeFileSync(join(components, "CtaSection.astro"), component);
  writeFileSync(join(images, "terminal-backdrop-portrait.jpg"), jpeg(mobile[0], mobile[1]));
  writeFileSync(join(images, "cta-backdrop.jpg"), jpeg(desktop[0], desktop[1]));
  return directory;
}

function run(directory) {
  return spawnSync(process.execPath, [script, "--root", directory], { encoding: "utf8" });
}

function assertFails(component, message) {
  const directory = layout(component);
  try {
    const result = run(directory);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, new RegExp(message));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the CTA serves a portrait crop below 640px with a wide fallback", () => {
  const directory = layout();
  try {
    const result = run(directory);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /1496x1688 portrait crop below 639px/);
    assert.match(result.stdout, /3000x1008 landscape fallback/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a wide image in the mobile slot fails the aspect-ratio assertion", () => {
  const directory = layout(realComponent, [3000, 1008]);
  try {
    const result = run(directory);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /mobile asset must be portrait/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a missing mobile media breakpoint fails", () => {
  assertFails(realComponent.replace('media="(max-width: 639px)"', 'media="(max-width: 768px)"'), /639px/);
});

test("removing the mobile source fails", () => {
  assertFails(
    realComponent.replace(
      /\s*<source\s+media="\(max-width: 639px\)"\s+srcset=\{mobileBackdropFallback[\s\S]*?\/>/,
      "",
    ),
    /expected 2 mobile sources/,
  );
});

test("a desktop source placed before the mobile sources fails", () => {
  const mobile = realComponent.match(/\s*<source\s+media="\(max-width: 639px\)"[\s\S]*?type="image\/jpeg"\s*\/>/)[0];
  assertFails(
    realComponent.replace(mobile, "").replace(
      /(<source\s+srcset=\{desktopBackdrop\.srcSet\.attribute\}[\s\S]*?\/>)/,
      `$1${mobile}`,
    ),
    /mobile sources must precede/,
  );
});

test("a stale desktopSizes hint fails", () => {
  assertFails(
    realComponent.replace(
      'const desktopSizes = "(min-width: 1470px) 100vw, (min-width: 1024px) 1470px, 1190px";',
      'const desktopSizes = "100vw";',
    ),
    /desktopSizes is missing/,
  );
});
