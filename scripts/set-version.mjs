#!/usr/bin/env node
/** Set the release version across the workspace, Cargo, and the CLI banner. */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error("usage: node scripts/set-version.mjs <semver>");
  process.exit(1);
}

const manifests = readdirSync(join(root, "packages"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => `packages/${entry.name}/package.json`)
  .filter((relative) => existsSync(join(root, relative)));
const platformDir = join(root, "packages", "platform");
if (existsSync(platformDir)) {
  for (const name of readdirSync(platformDir)) {
    const relative = `packages/platform/${name}/package.json`;
    if (existsSync(join(root, relative))) manifests.push(relative);
  }
}
manifests.unshift("package.json");

for (const relative of manifests) {
  const path = join(root, relative);
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.version = version;
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

const versionPath = join(root, "packages", "protocol", "src", "index.ts");
const versionSource = readFileSync(versionPath, "utf8");
if (!/export const SHRIKE_VERSION = "[^"]+";/.test(versionSource)) {
  console.error(`FAIL version: could not update ${versionPath}`);
  process.exit(1);
}
if (!versionSource.includes(`export const SHRIKE_VERSION = "${version}";`)) {
  writeFileSync(
    versionPath,
    versionSource.replace(
      /export const SHRIKE_VERSION = "[^"]+";/,
      `export const SHRIKE_VERSION = "${version}";`,
    ),
  );
}

const cargoPath = join(root, "Cargo.toml");
const cargo = readFileSync(cargoPath, "utf8");
const cargoMatch = /(\[workspace\.package\][\s\S]*?\nversion = ")([^"]+)(")/.exec(cargo);
if (!cargoMatch) {
  console.error(`FAIL version: could not update [workspace.package] in ${cargoPath}`);
  process.exit(1);
}
if (cargoMatch[2] !== version) {
  writeFileSync(
    cargoPath,
    cargo.replace(cargoMatch[0], () => `${cargoMatch[1]}${version}${cargoMatch[3]}`),
  );
}

console.log(`OK: set version ${version} in ${manifests.length} manifests, version.ts, and Cargo.toml`);
