import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { analyzeCoverage } from "../src/index.ts";

/**
 * Coverage reports are a pure projection of the snapshot and the parsed input:
 * one record per symbol, exact summaries, canonical order, and cold-code
 * advisories that can only ever be advice. These generated cases cover both
 * supported range shapes (Istanbul lines and V8/normalized bytes) and every
 * status combination.
 */

function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x1_0000_0000;
  };
}

function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), "shrike-coverage-property-"));
  mkdirSync(join(root, "src"), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function statusForRanges(symbol, ranges, kind) {
  if (!ranges) return "unknown";
  const startLine = symbol.span.line;
  const endLine = symbol.span.line + Math.max(1, symbol.lines) - 1;
  let covered = false;
  let uncovered = false;
  for (const range of ranges) {
    const overlaps = kind === "bytes"
      ? range.start < symbol.span.end && symbol.span.start < range.end
      : range.start <= endLine && startLine <= range.end;
    if (!overlaps) continue;
    if (range.count > 0) covered = true;
    else uncovered = true;
  }
  if (covered && uncovered) return "partial";
  if (covered) return "covered";
  return "uncovered";
}

test("coverage records, files, summary, and advisories are exact projections", (t) => {
  for (let seed = 1; seed <= 32; seed += 1) {
    const random = generator(seed);
    const root = workspace(t);
    const fileCount = 1 + Math.floor(random() * 4);
    const files = Array.from({ length: fileCount }, (_, index) => `src/f${index}.ts`);
    const symbols = [];
    for (let index = 0; index < fileCount; index += 1) {
      const count = Math.floor(random() * 4);
      for (let symbolIndex = 0; symbolIndex < count; symbolIndex += 1) {
        const start = Math.floor(random() * 160);
        const end = start + 1 + Math.floor(random() * 40);
        const line = 1 + Math.floor(random() * 20);
        symbols.push({
          key: `${files[index]}#s${symbolIndex}`,
          file: files[index],
          span: { start, end, line, column: 1 },
          lines: 1 + Math.floor(random() * 4),
        });
      }
    }

    const istanbul = seed % 2 === 0;
    const coverage = {};
    for (const [index, file] of files.entries()) {
      if (index !== 0 && random() < 0.25) continue;
      const rangeCount = 1 + Math.floor(random() * 5);
      if (istanbul) {
        const statementMap = {};
        const counts = {};
        for (let index = 0; index < rangeCount; index += 1) {
          const start = 1 + Math.floor(random() * 24);
          statementMap[String(index)] = {
            start: { line: start, column: 0 },
            end: { line: start + Math.floor(random() * 4), column: 0 },
          };
          counts[String(index)] = Math.floor(random() * 3);
        }
        const absolute = join(root, file);
        coverage[absolute] = { path: absolute, statementMap, s: counts };
      } else {
        coverage[file] = {
          ranges: Array.from({ length: rangeCount }, () => {
            const start = Math.floor(random() * 200);
            return { start, end: start + 1 + Math.floor(random() * 60), count: Math.floor(random() * 3) };
          }),
        };
      }
    }
    const inputPath = join(root, "coverage.json");
    writeFileSync(inputPath, JSON.stringify(istanbul ? coverage : { files: coverage }));

    const live = symbols.filter(() => random() < 0.5).map((symbol) => symbol.key);
    const snapshot = { files: files.map((path) => ({ path })), symbols, live };
    const report = analyzeCoverage(root, snapshot, { path: inputPath });
    const again = analyzeCoverage(root, snapshot, { path: inputPath });

    assert.equal(report.format, istanbul ? "istanbul" : "normalized", `seed ${seed}`);
    assert.equal(JSON.stringify(report), JSON.stringify(again), `seed ${seed}: bytes drift`);
    assert.match(report.inputHash, /^sha256:[0-9a-f]{64}$/);

    const expectedRecords = symbols
      .map((symbol) => {
        const ranges = coverage[istanbul ? join(root, symbol.file) : symbol.file] === undefined
          ? undefined
          : istanbul
            ? Object.entries(coverage[join(root, symbol.file)].statementMap).map(([id, statement]) => ({
              start: statement.start.line,
              end: Math.max(statement.start.line, statement.end.line),
              count: coverage[join(root, symbol.file)].s[id] ?? 0,
            }))
            : coverage[symbol.file].ranges;
        return {
          symbol: symbol.key,
          file: symbol.file,
          status: statusForRanges(symbol, ranges, istanbul ? "lines" : "bytes"),
        };
      })
      .sort((left, right) =>
        (left.file < right.file ? -1 : left.file > right.file ? 1 : 0)
        || (left.symbol < right.symbol ? -1 : left.symbol > right.symbol ? 1 : 0));
    assert.deepEqual(report.records, expectedRecords, `seed ${seed}: records`);

    const counts = { covered: 0, uncovered: 0, partial: 0, unknown: 0 };
    for (const record of report.records) counts[record.status] += 1;
    assert.deepEqual(report.summary, {
      files: report.files.length,
      symbols: report.records.length,
      ...counts,
    }, `seed ${seed}: summary`);

    const expectedFiles = [...new Set([...files, ...Object.keys(coverage).map((path) =>
      path.startsWith(root) ? path.slice(root.length + 1) : path)])].sort();
    assert.deepEqual(report.files.map((file) => file.file), expectedFiles, `seed ${seed}: files`);
    for (const record of report.files) {
      const records = report.records.filter((item) => item.file === record.file);
      assert.equal(record.symbols, records.length, `seed ${seed}: ${record.file} symbol count`);
      assert.equal(
        record.covered,
        records.filter((item) => item.status === "covered").length,
        `seed ${seed}: ${record.file} covered count`,
      );
    }

    const liveSet = new Set(live);
    const expectedAdvisories = report.records
      .filter((record) => record.status === "uncovered" && liveSet.has(record.symbol))
      .map((record) => ({ code: "cold-code", symbol: record.symbol, file: record.file }));
    assert.deepEqual(report.advisories, expectedAdvisories, `seed ${seed}: advisories`);
    assert.ok(report.advisories.every((advisory) => advisory.code === "cold-code"));
    assert.equal("candidates" in report, false, "coverage is never deletion authority");
  }
});

test("every format is detected from the shape it parses", (t) => {
  const root = workspace(t);
  const snapshot = {
    files: [{ path: "src/a.ts" }],
    symbols: [{ key: "src/a.ts#a", file: "src/a.ts", span: { start: 0, end: 10, line: 1, column: 1 }, lines: 1 }],
  };
  const v8 = join(root, "v8.json");
  writeFileSync(v8, JSON.stringify({ result: [{ url: `file://${join(root, "src/a.ts")}`, functions: [{ ranges: [{ startOffset: 0, endOffset: 10, count: 1 }] }] }] }));
  assert.equal(analyzeCoverage(root, snapshot, { path: v8 }).format, "v8");

  const istanbul = join(root, "istanbul.json");
  writeFileSync(istanbul, JSON.stringify({
    [join(root, "src/a.ts")]: {
      path: join(root, "src/a.ts"),
      statementMap: { "0": { start: { line: 1 }, end: { line: 1 } } },
      s: { "0": 1 },
    },
  }));
  assert.equal(analyzeCoverage(root, snapshot, { path: istanbul }).format, "istanbul");

  const normalized = join(root, "normalized.json");
  writeFileSync(normalized, JSON.stringify({ files: { "src/a.ts": { ranges: [{ start: 0, end: 10, count: 0 }] } } }));
  assert.equal(analyzeCoverage(root, snapshot, { path: normalized }).format, "normalized");

  const directory = join(root, "mixed");
  mkdirSync(directory);
  writeFileSync(join(directory, "a.json"), JSON.stringify({
    [join(root, "src/a.ts")]: {
      path: join(root, "src/a.ts"),
      statementMap: { "0": { start: { line: 1 }, end: { line: 1 } } },
      s: { "0": 1 },
    },
  }));
  writeFileSync(join(directory, "b.json"), JSON.stringify({ result: [{ url: `file://${join(root, "src/a.ts")}`, functions: [] }] }));
  assert.equal(analyzeCoverage(root, snapshot, { path: directory }).format, "mixed");
});
