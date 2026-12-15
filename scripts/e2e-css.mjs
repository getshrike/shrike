#!/usr/bin/env node
/**
 * End-to-end `clean --css`, `--keyframes`, `--font-face`, and `--css-token`
 * gate.
 *
 * Only a CSS Module rule whose whole selector is unused and whose selector has
 * no type, id, attribute, or functional pseudo part carries a removal span.
 * A shared selector and a nested rule stay advisory. The same rule applies to
 * keyframes, font faces, and custom-property declarations: only a definition
 * that owns its whole span is removable. Every action verifies in a branch
 * worktree and writes a receipt with deletion coverage.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "packages", "cli", "src", "main.ts");
const engine = process.env.SHRIKE_ENGINE ?? join(root, "target", "debug", "shrike-engine");
if (!existsSync(engine)) {
  console.error(`SKIP e2e-css: engine not found at ${engine}`);
  process.exit(0);
}

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  return result.stdout.trim();
}

function write(cwd, path, content) {
  const full = join(cwd, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function run(cwd, args) {
  return spawnSync(process.execPath, [cli, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, SHRIKE_ENGINE: engine, NO_COLOR: "1" },
  });
}

const directory = mkdtempSync(join(tmpdir(), "shrike-css-"));
try {
  git(directory, ["init", "-q", "-b", "main"]);
  git(directory, ["config", "user.email", "e2e@shrike.local"]);
  git(directory, ["config", "user.name", "E2E"]);
  write(directory, "package.json", `${JSON.stringify({
    name: "css-e2e",
    private: true,
    type: "module",
  }, null, 2)}\n`);
  write(directory, "shrike.config.ts", [
    'import type { ShrikeConfig } from "getshrike/config";',
    "const config: Partial<ShrikeConfig> = {",
    '  include: ["**/*.ts", "**/*.tsx", "**/*.css"],',
    '  checks: [{ name: "noop", command: "true" }],',
    "};",
    "export default config;",
    "",
  ].join("\n"));
  write(directory, "src/a.module.css", [
    ".used {",
    "  color: red;",
    '  font-family: "Used Face", sans-serif;',
    "  animation: used-spin 1s;",
    "  --used-token: 1px;",
    "  --unused-token: 2px;",
    "  border-color: var(--used-token);",
    "}",
    "/* a comment must not shift the removal span */",
    ".unused:hover { color: blue; }",
    ".shared, .usedToo { color: green; }",
    "@media (min-width: 1px) { .nested { color: black; } }",
    "@keyframes used-spin { from { opacity: 0; } }",
    "@keyframes unused-fade { from { opacity: 0; } }",
    "@font-face {",
    '  font-family: "Used Face";',
    "  src: url(used.woff2);",
    "}",
    "@font-face {",
    '  font-family: "Unused Face";',
    "  src: url(unused.woff2);",
    "}",
    "",
  ].join("\n"));
  write(directory, "src/a.tsx", [
    'import styles from "./a.module.css";',
    "export const A = () => <div className={styles.used} />;",
    "export const B = () => <div className={styles.usedToo} />;",
    "",
  ].join("\n"));
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-q", "-m", "base"]);

  const dry = run(directory, ["clean", "--css", "--dry-run", "--json"]);
  assert.equal(dry.status, 1, `dry-run exit: ${dry.stderr}`);
  const planned = JSON.parse(dry.stdout);
  assert.deepEqual(planned.removals.map((removal) => removal.subject), [
    "src/a.module.css#.unused",
  ], `unexpected CSS removals: ${JSON.stringify(planned.removals)}`);
  assert.deepEqual(planned.skipped, [
    "src/a.module.css#.nested",
    "src/a.module.css#.shared",
  ], `unexpected skipped classes: ${JSON.stringify(planned.skipped)}`);

  const applied = run(directory, ["clean", "--css", "--json"]);
  assert.equal(applied.status, 0, `apply exit: ${applied.stderr} ${applied.stdout}`);
  const output = JSON.parse(applied.stdout);
  assert.equal(output.outcome, "verified");
  assert.equal(output.receipts.length, 1);
  const receipt = JSON.parse(readFileSync(join(directory, output.receipts[0]), "utf8"));
  assert.equal(receipt.batch.action, "remove-css-class");
  assert.deepEqual(receipt.batch.symbols, ["src/a.module.css#.unused"]);
  assert.equal(receipt.deletionCoverage.verdict, "complete");
  assert.equal(receipt.deletionCoverage.removedLines, 1);

  const branches = git(directory, ["branch", "--list", "shrike/cleanup-css-*"])
    .split("\n")
    .map((line) => line.trim().replace(/^\* /, ""))
    .filter(Boolean);
  assert.equal(branches.length, 1, "expected one CSS-removal branch");
  const branchSource = git(directory, ["show", `${branches[0]}:src/a.module.css`]);
  assert.ok(!branchSource.includes(".unused"), "the unused rule was not removed");
  assert.ok(branchSource.includes(".used"), "the live rule must stay in place");
  assert.ok(branchSource.includes(".shared, .usedToo"), "a shared selector must not be split");
  assert.ok(branchSource.includes(".nested"), "a nested rule must stay advisory");
  console.log("ok clean --css removes only whole unused rules and verifies");

  function appliedBranch(glob) {
    const branches = git(directory, ["branch", "--list", glob])
      .split("\n")
      .map((line) => line.trim().replace(/^\* /, ""))
      .filter(Boolean);
    assert.equal(branches.length, 1, `expected one branch for ${glob}`);
    return branches[0];
  }

  const keyframesDry = run(directory, ["clean", "--keyframes", "--dry-run", "--json"]);
  assert.equal(keyframesDry.status, 1, `keyframes dry-run exit: ${keyframesDry.stderr}`);
  const keyframesPlan = JSON.parse(keyframesDry.stdout);
  assert.equal(keyframesPlan.action, "remove-keyframes");
  assert.deepEqual(keyframesPlan.removals.map((removal) => removal.subject), [
    "src/a.module.css#@keyframes unused-fade",
  ], `unexpected keyframes removals: ${JSON.stringify(keyframesPlan.removals)}`);
  const keyframesApplied = run(directory, ["clean", "--keyframes", "--json"]);
  assert.equal(keyframesApplied.status, 0, `keyframes apply exit: ${keyframesApplied.stderr} ${keyframesApplied.stdout}`);
  const keyframesOutput = JSON.parse(keyframesApplied.stdout);
  assert.equal(keyframesOutput.outcome, "verified");
  assert.equal(keyframesOutput.action, "remove-keyframes");
  const keyframesReceipt = JSON.parse(readFileSync(join(directory, keyframesOutput.receipts[0]), "utf8"));
  assert.equal(keyframesReceipt.batch.action, "remove-keyframes");
  assert.deepEqual(keyframesReceipt.batch.symbols, ["src/a.module.css#@keyframes unused-fade"]);
  assert.equal(keyframesReceipt.deletionCoverage.verdict, "complete");
  const keyframesBranch = appliedBranch("shrike/cleanup-css-keyframes-*");
  const keyframesSource = git(directory, ["show", `${keyframesBranch}:src/a.module.css`]);
  assert.ok(!keyframesSource.includes("unused-fade"), "the unused keyframes block was not removed");
  assert.ok(keyframesSource.includes("used-spin"), "the referenced keyframes block must stay");

  const fontDry = run(directory, ["clean", "--font-face", "--dry-run", "--json"]);
  assert.equal(fontDry.status, 1, `font-face dry-run exit: ${fontDry.stderr}`);
  const fontPlan = JSON.parse(fontDry.stdout);
  assert.equal(fontPlan.action, "remove-font-face");
  assert.deepEqual(fontPlan.removals.map((removal) => removal.subject), [
    "src/a.module.css#@font-face Unused Face",
  ], `unexpected font-face removals: ${JSON.stringify(fontPlan.removals)}`);
  const fontApplied = run(directory, ["clean", "--font-face", "--json"]);
  assert.equal(fontApplied.status, 0, `font-face apply exit: ${fontApplied.stderr} ${fontApplied.stdout}`);
  const fontOutput = JSON.parse(fontApplied.stdout);
  assert.equal(fontOutput.outcome, "verified");
  const fontReceipt = JSON.parse(readFileSync(join(directory, fontOutput.receipts[0]), "utf8"));
  assert.equal(fontReceipt.batch.action, "remove-font-face");
  assert.deepEqual(fontReceipt.batch.symbols, ["src/a.module.css#@font-face Unused Face"]);
  assert.equal(fontReceipt.deletionCoverage.verdict, "complete");
  assert.ok(fontReceipt.deletionCoverage.removedLines >= 1);
  const fontBranch = appliedBranch("shrike/cleanup-css-font-face-*");
  const fontSource = git(directory, ["show", `${fontBranch}:src/a.module.css`]);
  assert.ok(!fontSource.includes("Unused Face"), "the unused font face was not removed");
  assert.ok(fontSource.includes("Used Face"), "the referenced font face must stay");

  const tokenDry = run(directory, ["clean", "--css-token", "--dry-run", "--json"]);
  assert.equal(tokenDry.status, 1, `token dry-run exit: ${tokenDry.stderr}`);
  const tokenPlan = JSON.parse(tokenDry.stdout);
  assert.equal(tokenPlan.action, "remove-css-token");
  assert.deepEqual(tokenPlan.removals.map((removal) => removal.subject), [
    "src/a.module.css#--unused-token",
  ], `unexpected token removals: ${JSON.stringify(tokenPlan.removals)}`);
  const tokenApplied = run(directory, ["clean", "--css-token", "--json"]);
  assert.equal(tokenApplied.status, 0, `token apply exit: ${tokenApplied.stderr} ${tokenApplied.stdout}`);
  const tokenOutput = JSON.parse(tokenApplied.stdout);
  assert.equal(tokenOutput.outcome, "verified");
  const tokenReceipt = JSON.parse(readFileSync(join(directory, tokenOutput.receipts[0]), "utf8"));
  assert.equal(tokenReceipt.batch.action, "remove-css-token");
  assert.deepEqual(tokenReceipt.batch.symbols, ["src/a.module.css#--unused-token"]);
  assert.equal(tokenReceipt.deletionCoverage.verdict, "complete");
  assert.equal(tokenReceipt.deletionCoverage.removedLines, 1);
  const tokenBranch = appliedBranch("shrike/cleanup-css-token-*");
  const tokenSource = git(directory, ["show", `${tokenBranch}:src/a.module.css`]);
  assert.ok(!tokenSource.includes("--unused-token"), "the unused custom property was not removed");
  assert.ok(tokenSource.includes("--used-token"), "the referenced custom property must stay");
  console.log("ok clean --keyframes, --font-face, and --css-token remove only unused definitions");

  write(directory, "src/dynamic.module.css", [
    "@keyframes maybe-used { from { opacity: 0; } }",
    "@font-face {",
    '  font-family: "Maybe Used";',
    "  src: url(maybe.woff2);",
    "}",
    ".dynamic { animation: var(--anim); font: var(--body); }",
    "",
  ].join("\n"));
  git(directory, ["add", "-A"]);
  git(directory, ["commit", "-q", "-m", "dynamic usage"]);

  const dynamicKeyframes = run(directory, ["clean", "--keyframes", "--dry-run", "--json"]);
  assert.equal(dynamicKeyframes.status, 0, `dynamic keyframes exit: ${dynamicKeyframes.stderr}`);
  const dynamicKeyframesPlan = JSON.parse(dynamicKeyframes.stdout);
  assert.deepEqual(dynamicKeyframesPlan.removals, [], "animation: var() must block every keyframes removal");
  assert.ok(
    dynamicKeyframesPlan.skipped.includes("src/a.module.css#@keyframes unused-fade"),
    `unexpected dynamic keyframes plan: ${JSON.stringify(dynamicKeyframesPlan)}`,
  );

  const dynamicFonts = run(directory, ["clean", "--font-face", "--dry-run", "--json"]);
  assert.equal(dynamicFonts.status, 0, `dynamic font-face exit: ${dynamicFonts.stderr}`);
  const dynamicFontsPlan = JSON.parse(dynamicFonts.stdout);
  assert.deepEqual(dynamicFontsPlan.removals, [], "font: var() must block every font-face removal");
  assert.ok(
    dynamicFontsPlan.skipped.includes("src/a.module.css#@font-face Unused Face"),
    `unexpected dynamic font-face plan: ${JSON.stringify(dynamicFontsPlan)}`,
  );
  console.log("ok dynamic animation and font values fail closed for keyframes and font faces");

  // JS-provided classes/custom properties, next/font variables, JS reads, and
  // token liveness: protected usage must suppress warnings/removals while
  // genuinely unreferenced classes and tokens stay reportable.
  const jsDirectory = mkdtempSync(join(tmpdir(), "shrike-css-js-"));
  try {
    git(jsDirectory, ["init", "-q", "-b", "main"]);
    git(jsDirectory, ["config", "user.email", "e2e@shrike.local"]);
    git(jsDirectory, ["config", "user.name", "E2E"]);
    write(jsDirectory, "package.json", `${JSON.stringify({
      name: "css-js-e2e",
      private: true,
      type: "module",
    }, null, 2)}\n`);
    write(jsDirectory, "shrike.config.ts", [
      'import type { ShrikeConfig } from "getshrike/config";',
      "const config: Partial<ShrikeConfig> = {",
      '  include: ["**/*.ts", "**/*.tsx", "**/*.css"],',
      '  checks: [{ name: "noop", command: "true" }],',
      "};",
      "export default config;",
      "",
    ].join("\n"));
    write(jsDirectory, "src/runtime.module.css", [
      ".theme-reveal {",
      "  color: red;",
      "}",
      ".used {",
      "  font-family: var(--font-inter);",
      "  color: var(--reveal-x);",
      "  border-color: var(--reveal-y);",
      "}",
      ".dead-rule {",
      "  color: var(--dead-token);",
      "}",
      ".unused {",
      "  color: blue;",
      "}",
      "/* --unused-token is mentioned in a comment */",
      ":root {",
      "  --reveal-x: red;",
      "  --js-read: green;",
      "  --unused-token: black;",
      "  --dead-token: gray;",
      "}",
      "",
    ].join("\n"));
    write(jsDirectory, "src/app.tsx", [
      'import { Inter } from "next/font/google";',
      'import styles from "./runtime.module.css";',
      "",
      'const inter = Inter({ variable: "--font-inter", subsets: ["latin"] });',
      'const note = "--unused-token";',
      'document.documentElement.classList.add("theme-reveal");',
      'document.documentElement.style.setProperty("--reveal-y", "blue");',
      'const read = getComputedStyle(document.documentElement).getPropertyValue("--js-read");',
      'const missing = getComputedStyle(document.documentElement).getPropertyValue("--missing");',
      "",
      "export const App = () => (",
      '  <div className={styles.used} data-note={note} style={{ "--reveal-x": read, fontFamily: inter.style.fontFamily }}>',
      "    {missing}",
      "  </div>",
      ");",
      "",
    ].join("\n"));
    git(jsDirectory, ["add", "-A"]);
    git(jsDirectory, ["commit", "-q", "-m", "js runtime styling"]);

    const style = run(jsDirectory, ["style", "--json"]);
    assert.equal(style.status, 1, `style exit: ${style.stderr} ${style.stdout}`);
    const styleReport = JSON.parse(style.stdout);
    assert.deepEqual(
      styleReport.unusedClasses.map((entry) => entry.name).sort(),
      ["dead-rule", "unused"],
      `unexpected unused classes: ${JSON.stringify(styleReport.unusedClasses)}`,
    );
    assert.ok(
      styleReport.unusedClasses.every((entry) => entry.deletable && entry.reason === "unreferenced-class"),
      `unexpected class deletability: ${JSON.stringify(styleReport.unusedClasses)}`,
    );
    assert.deepEqual(
      styleReport.unusedTokens.map((entry) => entry.name).sort(),
      ["--dead-token", "--unused-token"],
      `unexpected unused tokens: ${JSON.stringify(styleReport.unusedTokens)}`,
    );
    assert.ok(
      styleReport.unusedTokens.every((entry) => entry.deletable && entry.reason === "unreferenced-custom-property"),
      `unexpected token deletability: ${JSON.stringify(styleReport.unusedTokens)}`,
    );
    assert.deepEqual(
      styleReport.brokenReferences.map((entry) => entry.name),
      ["--missing"],
      `unexpected broken references: ${JSON.stringify(styleReport.brokenReferences)}`,
    );
    assert.deepEqual(styleReport.diagnostics, []);

    const jsTokenDry = run(jsDirectory, ["clean", "--css-token", "--dry-run", "--json"]);
    assert.equal(jsTokenDry.status, 1, `js token dry-run exit: ${jsTokenDry.stderr}`);
    const jsTokenPlan = JSON.parse(jsTokenDry.stdout);
    assert.equal(jsTokenPlan.action, "remove-css-token");
    assert.deepEqual(
      jsTokenPlan.removals.map((removal) => removal.subject).sort(),
      ["src/runtime.module.css#--dead-token", "src/runtime.module.css#--unused-token"],
      `unexpected JS token removals: ${JSON.stringify(jsTokenPlan)}`,
    );
    const jsTokenApplied = run(jsDirectory, ["clean", "--css-token", "--json"]);
    assert.equal(jsTokenApplied.status, 0, `js token apply exit: ${jsTokenApplied.stderr} ${jsTokenApplied.stdout}`);
    const jsTokenOutput = JSON.parse(jsTokenApplied.stdout);
    assert.equal(jsTokenOutput.outcome, "verified");
    const jsTokenBranches = git(jsDirectory, ["branch", "--list", "shrike/cleanup-css-token-*"])
      .split("\n")
      .map((line) => line.trim().replace(/^\* /, ""))
      .filter(Boolean);
    assert.equal(jsTokenBranches.length, 1, "expected one JS token-removal branch");
    const jsTokenSource = git(jsDirectory, ["show", `${jsTokenBranches[0]}:src/runtime.module.css`]);
    assert.ok(!jsTokenSource.includes("--unused-token:"), "the unreferenced custom property survived");
    assert.ok(!jsTokenSource.includes("--dead-token:"), "the dead-rule-only custom property survived");
    assert.ok(jsTokenSource.includes("--unused-token is mentioned in a comment"), "unrelated comments must stay");
    assert.ok(jsTokenSource.includes("--js-read"), "a JS-read custom property must stay");
    assert.ok(jsTokenSource.includes("--reveal-x"), "a JS-written custom property must stay");

    const jsClassDry = run(jsDirectory, ["clean", "--css", "--dry-run", "--json"]);
    assert.equal(jsClassDry.status, 1, `js class dry-run exit: ${jsClassDry.stderr}`);
    const jsClassPlan = JSON.parse(jsClassDry.stdout);
    assert.equal(jsClassPlan.action, "remove-css-class");
    assert.deepEqual(
      jsClassPlan.removals.map((removal) => removal.subject).sort(),
      ["src/runtime.module.css#.dead-rule", "src/runtime.module.css#.unused"],
      `unexpected JS class removals: ${JSON.stringify(jsClassPlan)}`,
    );
    const jsClassApplied = run(jsDirectory, ["clean", "--css", "--json"]);
    assert.equal(jsClassApplied.status, 0, `js class apply exit: ${jsClassApplied.stderr} ${jsClassApplied.stdout}`);
    const jsClassOutput = JSON.parse(jsClassApplied.stdout);
    assert.equal(jsClassOutput.outcome, "verified");
    const jsClassBranches = git(jsDirectory, ["branch", "--list", "shrike/cleanup-css-????????????"])
      .split("\n")
      .map((line) => line.trim().replace(/^\* /, ""))
      .filter(Boolean);
    assert.equal(jsClassBranches.length, 1, "expected one JS class-removal branch");
    const jsClassSource = git(jsDirectory, ["show", `${jsClassBranches[0]}:src/runtime.module.css`]);
    assert.ok(!jsClassSource.includes(".unused"), "the unused class survived");
    assert.ok(!jsClassSource.includes(".dead-rule"), "the dead class with a token reference survived");
    assert.ok(jsClassSource.includes(".theme-reveal"), "a classList-toggled class must stay");
    assert.ok(jsClassSource.includes(".used"), "a live class must stay");
    console.log("ok JS classes, next/font, custom-property writes/reads, and token liveness");

    write(jsDirectory, "src/dynamic-runtime.ts", [
      "export function toggle(el: HTMLElement, name: string): string | null {",
      "  el.classList.toggle(name);",
      '  el.style.setProperty(name, "red");',
      "  return getComputedStyle(el).getPropertyValue(name);",
      "}",
      "",
    ].join("\n"));
    git(jsDirectory, ["add", "-A"]);
    git(jsDirectory, ["commit", "-q", "-m", "dynamic runtime styling"]);

    const dynamicStyle = run(jsDirectory, ["style", "--json"]);
    assert.equal(dynamicStyle.status, 0, `dynamic style exit: ${dynamicStyle.stderr} ${dynamicStyle.stdout}`);
    const dynamicStyleReport = JSON.parse(dynamicStyle.stdout);
    assert.ok(
      dynamicStyleReport.unusedClasses.length > 0
        && dynamicStyleReport.unusedClasses.every((entry) => !entry.deletable && entry.reason === "dynamic-class-name"),
      `dynamic classes must stay advisory: ${JSON.stringify(dynamicStyleReport.unusedClasses)}`,
    );
    assert.deepEqual(
      dynamicStyleReport.unusedTokens.map((entry) => `${entry.name}:${entry.deletable}:${entry.reason}`).sort(),
      [
        "--dead-token:false:dynamic-usage",
        "--unused-token:false:dynamic-usage",
      ],
      `dynamic tokens must stay advisory: ${JSON.stringify(dynamicStyleReport.unusedTokens)}`,
    );
    assert.deepEqual(dynamicStyleReport.brokenReferences, []);

    const dynamicTokens = run(jsDirectory, ["clean", "--css-token", "--dry-run", "--json"]);
    assert.equal(dynamicTokens.status, 0, `dynamic token dry-run exit: ${dynamicTokens.stderr}`);
    const dynamicTokensPlan = JSON.parse(dynamicTokens.stdout);
    assert.deepEqual(dynamicTokensPlan.removals, [], "dynamic property access must block token removals");
    assert.ok(
      dynamicTokensPlan.skipped.includes("src/runtime.module.css#--unused-token"),
      `dynamic token plan: ${JSON.stringify(dynamicTokensPlan)}`,
    );

    const dynamicClasses = run(jsDirectory, ["clean", "--css", "--dry-run", "--json"]);
    assert.equal(dynamicClasses.status, 0, `dynamic class dry-run exit: ${dynamicClasses.stderr}`);
    const dynamicClassesPlan = JSON.parse(dynamicClasses.stdout);
    assert.deepEqual(dynamicClassesPlan.removals, [], "dynamic class access must block class removals");
    assert.ok(
      dynamicClassesPlan.skipped.includes("src/runtime.module.css#.unused"),
      `dynamic class plan: ${JSON.stringify(dynamicClassesPlan)}`,
    );
    console.log("ok dynamic classList and style property access fail closed");
  } finally {
    rmSync(jsDirectory, { recursive: true, force: true });
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
