import test from "node:test";
import assert from "node:assert/strict";

import {
  memberDiagnostics,
  parseErrorCount,
  summarizeDiagnostics,
} from "../src/diagnostics.ts";

const diagnostic = (category, actionable, code, severity, message, file) => ({
  category, actionable, code, severity, message, file,
});

test("grouping uses the category declared by the producer", () => {
  const summary = summarizeDiagnostics([
    diagnostic("parse", true, "parse_error", "error", "cannot parse", "a.ts"),
    diagnostic("asset-import", false, "unresolved_import", "info", "not source", "b.tsx"),
    diagnostic("unresolved-import", true, "unresolved_import", "warning", "cannot resolve", "c.ts"),
    diagnostic("unresolved-import", true, "unresolved_import", "warning", "cannot resolve", "d.ts"),
    diagnostic("build-evidence", true, "build_stale", "warning", "stale build", "e.ts"),
  ]);

  assert.equal(summary.total, 5);
  assert.equal(summary.actionable, 4);
  assert.equal(summary.informational, 1);
  assert.equal(summary.bySeverity.error, 1);
  assert.equal(summary.bySeverity.warning, 3);
  assert.equal(summary.bySeverity.info, 1);
  assert.equal(summary.byCode.unresolved_import, 3);

  const unresolved = summary.groups.filter((group) => group.code === "unresolved_import");
  assert.equal(unresolved.length, 2);
  assert.deepEqual(
    unresolved.map((group) => [group.category, group.actionable, group.count]),
    [["unresolved-import", true, 2], ["asset-import", false, 1]],
  );
  assert.equal(summary.groups[0].category, "unresolved-import");
  assert.equal(summary.groups.some((group) => group.category === "build-evidence"), true);
});

test("orders actionable groups first, then by count, and caps sample files", () => {
  const items = [];
  for (let index = 0; index < 7; index += 1) {
    items.push(diagnostic("parse", true, "parse_error", "error", `cannot parse ${index}`, `file${index}.ts`));
  }
  items.push(diagnostic("asset-import", false, "asset_import", "info", "not source", "style.css"));

  const summary = summarizeDiagnostics(items);
  assert.equal(summary.groups[0].actionable, true);
  assert.equal(summary.groups[0].count, 7);
  assert.equal(summary.groups[0].files.length, 5);
  assert.deepEqual(summary.groups[0].files, [...summary.groups[0].files].sort());
  assert.equal(summary.groups[1].actionable, false);
  assert.equal(summary.actionable, 7);
  assert.equal(summary.informational, 1);
});

test("every declared category passes through unchanged", () => {
  const categories = [
    "parse", "asset-import", "unresolved-import", "boundary", "routing",
    "react", "next", "types", "build-evidence", "other",
  ];
  const summary = summarizeDiagnostics(
    categories.map((category, index) =>
      diagnostic(category, index % 2 === 0, `code_${index}`, "warning", `message ${index}`)),
  );
  assert.deepEqual(
    summary.groups.map((group) => group.category).sort(),
    [...categories].sort(),
  );
  assert.equal(summary.total, categories.length);
});

test("empty input produces an empty summary", () => {
  const summary = summarizeDiagnostics();
  assert.equal(summary.total, 0);
  assert.equal(summary.actionable, 0);
  assert.equal(summary.informational, 0);
  assert.deepEqual(summary.groups, []);
});

test("member diagnostics expose file, line, and name for scan output", () => {
  const members = memberDiagnostics([
    diagnostic(
      "types", false, "unused_enum_member", "warning",
      "`Status` declares enum member `Inactive` but no project reference reads it",
      "src/status.ts",
    ),
    diagnostic("types", false, "unused_class_member", "warning",
      "`Cache` declares member `drop` but no project reference reads it", "src/cache.ts"),
    diagnostic("types", false, "unused_symbol", "warning", "unrelated", "src/x.ts"),
    {
      ...diagnostic("types", false, "unused_namespace_member", "warning",
        "`Legacy` declares member `helper` but no project reference reads it", "src/legacy.ts"),
      span: { start: 10, end: 20, line: 4, column: 3 },
      removalSpan: { start: 10, end: 20, line: 4, column: 3 },
    },
  ]);
  assert.deepEqual(
    members.map((member) => [member.file, member.line, member.name, member.removable]),
    [
      ["src/cache.ts", 0, "drop", false],
      ["src/legacy.ts", 4, "helper", true],
      ["src/status.ts", 0, "Inactive", false],
    ],
  );
});

test("parse errors count only the parse category", () => {
  const summary = summarizeDiagnostics([
    diagnostic("parse", true, "parse_error", "error", "cannot parse", "a.ts"),
    diagnostic("parse", true, "unparsed_file", "warning", "cannot parse", "b.ts"),
    diagnostic("unresolved-import", true, "unresolved_import", "warning", "cannot resolve", "c.ts"),
  ]);
  assert.equal(parseErrorCount(summary), 2);
});
