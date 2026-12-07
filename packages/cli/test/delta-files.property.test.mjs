import test from "node:test";
import assert from "node:assert/strict";

import { deltaRelevantFiles } from "../src/delta-files.ts";

const FILES = ["a.ts", "b.ts", "c.ts"];

function deadShapes() {
  const shapes = [[]];
  for (let length = 1; length <= 3; length += 1) {
    const previous = shapes.filter((shape) => shape.length === length - 1);
    for (const shape of previous) {
      for (const file of FILES) {
        shapes.push([...shape, { symbol: `s${shape.length}`, file }]);
      }
    }
  }
  return shapes;
}

function subsets() {
  const result = [];
  for (let mask = 0; mask < 1 << FILES.length; mask += 1) {
    result.push(FILES.filter((_, index) => mask & (1 << index)));
  }
  return result;
}

test("the delta read scope is exactly the sorted union of newly dead symbols and files", () => {
  const shapes = deadShapes();
  const unusedShapes = subsets();
  assert.equal(shapes.length, 40);
  assert.equal(unusedShapes.length, 8);

  for (const newlyDead of shapes) {
    for (const newlyDeadFiles of unusedShapes) {
      const scope = deltaRelevantFiles({ newlyDead, newlyDeadFiles });
      const expected = [...new Set([
        ...newlyDead.map((item) => item.file),
        ...newlyDeadFiles,
      ])].sort();
      assert.deepEqual(scope, expected, `${JSON.stringify(newlyDead)} + ${newlyDeadFiles}`);

      assert.deepEqual(scope, [...scope].sort(), "the scope is sorted");
      assert.equal(new Set(scope).size, scope.length, "the scope is deduplicated");
      for (const file of scope) {
        assert.ok(
          newlyDead.some((item) => item.file === file) || newlyDeadFiles.includes(file),
          `${file} is named by the delta`,
        );
      }
      assert.equal(scope.includes("z.ts"), false, "an unrelated file never enters the scope");
    }
  }
});

test("the delta read scope collapses a file named by both lists", () => {
  assert.deepEqual(
    deltaRelevantFiles({
      newlyDead: [
        { file: "a.ts" },
        { file: "a.ts" },
        { file: "b.ts" },
      ],
      newlyDeadFiles: ["a.ts", "b.ts", "c.ts"],
    }),
    ["a.ts", "b.ts", "c.ts"],
  );
});
