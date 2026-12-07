#!/usr/bin/env node
/**
 * Site CTA check: below 640px the CTA must select the portrait crop, and the
 * wide landscape banner must remain the fallback. This protects the mobile
 * backdrop bug without a browser: it asserts the rendered source contract
 * (media breakpoint, source order, sizes hint) and the actual asset geometry.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { root: { type: "string" } } });
const root = resolve(values.root ?? new URL("..", import.meta.url).pathname);
const componentPath = join(root, "apps", "site", "src", "components", "CtaSection.astro");

function fail(message) {
  console.error(`FAIL site-cta: ${message}`);
  process.exit(1);
}

function attributes(tag) {
  const result = {};
  for (const match of tag.matchAll(/([a-zA-Z][\w-]*)=(?:"([^"]*)"|\{([^}]*)\})/g)) {
    result[match[1]] = match[2] !== undefined ? match[2] : `{${match[3]}}`;
  }
  return result;
}

/** Read the dimensions from the JPEG start-of-frame segment. */
function jpegSize(path) {
  const bytes = readFileSync(path);
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error(`${path} is not a JPEG`);
  }
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    let marker = bytes[offset + 1];
    while (marker === 0xff) {
      offset += 1;
      marker = bytes[offset + 1];
    }
    offset += 2;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > bytes.length) break;
    const length = bytes.readUInt16BE(offset);
    const isFrame =
      marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
    if (isFrame) {
      return {
        height: bytes.readUInt16BE(offset + 3),
        width: bytes.readUInt16BE(offset + 5),
      };
    }
    offset += length;
  }
  throw new Error(`${path} has no JPEG frame header`);
}

if (!existsSync(componentPath)) fail(`missing ${componentPath}`);
const component = readFileSync(componentPath, "utf8");
const componentDirectory = dirname(componentPath);

const picture = component.match(/<picture>([\s\S]*?)<\/picture>/);
if (!picture) fail("the CTA must render a <picture> element");

const sources = [...picture[1].matchAll(/<source\b([^>]*?)\/?>/g)].map((match) =>
  attributes(match[1]),
);
const images = [...picture[1].matchAll(/<img\b([^>]*?)\/?>/g)].map((match) =>
  attributes(match[1]),
);
if (images.length !== 1) fail(`expected 1 <img> fallback, found ${images.length}`);

const mobile = sources
  .map((source, index) => ({ ...source, index }))
  .filter((source) => source.media !== undefined);
const desktop = sources
  .map((source, index) => ({ ...source, index }))
  .filter((source) => source.media === undefined);
if (mobile.length !== 2) fail(`expected 2 mobile sources, found ${mobile.length}`);
if (desktop.length !== 1) fail(`expected 1 desktop source, found ${desktop.length}`);
if (sources.length !== 3) fail(`expected 3 <source> elements, found ${sources.length}`);

const breakpoints = new Set(
  mobile.map((source) => source.media.match(/^\(max-width:\s*(\d+)px\)$/)?.[1]),
);
if (breakpoints.size !== 1 || !breakpoints.has("639")) {
  fail(`mobile sources must use exactly (max-width: 639px), got ${[...breakpoints].join(", ")}`);
}
if (mobile.some((source) => source.index > desktop[0].index)) {
  fail("mobile sources must precede the desktop source for picture selection");
}
if (mobile[0].type !== "image/webp" || mobile[1].type !== "image/jpeg") {
  fail("mobile sources must offer webp first and jpeg second");
}
if (desktop[0].type !== "image/webp") fail("the desktop source must be webp");
if (mobile.some((source) => source.sizes !== "100vw")) {
  fail("mobile sources must use sizes=\"100vw\"");
}

const desktopSizes = component.match(/const desktopSizes = "([^"]+)";/)?.[1];
if (!desktopSizes) fail("missing the desktopSizes hint");
for (const token of ["(min-width: 1470px) 100vw", "(min-width: 1024px) 1470px", "1190px"]) {
  if (!desktopSizes.includes(token)) fail(`desktopSizes is missing ${JSON.stringify(token)}`);
}
if (images[0].sizes !== "{desktopSizes}") fail("the img fallback must use desktopSizes");
if (!images[0].src.includes("desktopBackdropFallback.src")) {
  fail("the img fallback must use the desktop jpg source");
}

const imported = new Map();
for (const match of component.matchAll(
  /import\s+(\w+)\s+from\s+"([^"]+\.(?:jpe?g|png|webp))";/g,
)) {
  imported.set(match[1], resolve(componentDirectory, match[2]));
}
const widthSets = new Map();
for (const match of component.matchAll(/const\s+(\w+)\s*=\s*\[([^\]]*)\];/g)) {
  widthSets.set(
    match[1],
    [...match[2].matchAll(/\d+/g)].map((width) => Number(width[0])),
  );
}
const calls = new Map();
for (const match of component.matchAll(
  /const\s+(\w+)\s*=\s*await\s+getImage\(\{([\s\S]*?)\}\);/g,
)) {
  const body = match[2];
  const inlineWidths = body.match(/widths:\s*\[([^\]]*)\]/)?.[1];
  calls.set(match[1], {
    src: body.match(/src:\s*(\w+)/)?.[1],
    format: body.match(/format:\s*"([^"]+)"/)?.[1],
    widths: inlineWidths !== undefined
      ? [...inlineWidths.matchAll(/\d+/g)].map((width) => Number(width[0]))
      : widthSets.get(body.match(/widths:\s*(\w+)/)?.[1]) ?? [],
  });
}

function imageFor(variable, expectedFormat) {
  const expression = sources
    .map((source) => source.srcset ?? "")
    .concat(images.map((image) => image.src ?? ""))
    .find((value) => value.includes(variable));
  if (!expression) fail(`${variable} is not used by the picture sources`);
  const call = calls.get(variable);
  if (!call) fail(`${variable} has no getImage call`);
  if (call.format !== expectedFormat) {
    fail(`${variable} must be ${expectedFormat}, got ${call.format}`);
  }
  const path = imported.get(call.src);
  if (!path) fail(`${variable} does not reference an imported asset`);
  if (!existsSync(path)) fail(`${variable} references a missing asset at ${path}`);
  return { path, widths: call.widths };
}

const mobileWebp = imageFor("mobileBackdrop", "webp");
const mobileJpeg = imageFor("mobileBackdropFallback", "jpg");
const desktopWebp = imageFor("desktopBackdrop", "webp");
const desktopJpeg = imageFor("desktopBackdropFallback", "jpg");
for (const widths of [mobileWebp.widths, mobileJpeg.widths]) {
  if (!widths.includes(390) || !widths.includes(1496)) {
    fail(`mobile widths must include 390 and 1496, got ${widths.join(", ")}`);
  }
}
for (const widths of [desktopWebp.widths, desktopJpeg.widths]) {
  if (!widths.includes(768) || !widths.includes(2880)) {
    fail(`desktop widths must include 768 and 2880, got ${widths.join(", ")}`);
  }
}

const portrait = jpegSize(mobileWebp.path);
const landscape = jpegSize(desktopJpeg.path);
if (!(portrait.height > portrait.width)) {
  fail(
    `the mobile asset must be portrait, got ${portrait.width}x${portrait.height} (${mobileWebp.path})`,
  );
}
if (!(landscape.width > landscape.height * 2)) {
  fail(
    `the desktop asset must be a wide banner, got ${landscape.width}x${landscape.height} (${desktopJpeg.path})`,
  );
}

console.log(
  `OK: CTA serves a ${portrait.width}x${portrait.height} portrait crop below 639px and a ${landscape.width}x${landscape.height} landscape fallback`,
);
