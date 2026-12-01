import test from "node:test";
import assert from "node:assert/strict";

import { scriptText } from "../src/script.ts";

test("a component script ends at a closing tag with whitespace before >", () => {
  const source = [
    "<template><div>hi</div></template>",
    '<script setup lang="ts">',
    "const value = 1;",
    "</script >",
  ].join("\n");
  assert.equal(scriptText("src/App.vue", source), "\nconst value = 1;\n");
});

test("a component script may close across a newline", () => {
  const source = [
    "<template><div>hi</div></template>",
    "<script>",
    "const value = 1;",
    "</script",
    ">",
  ].join("\n");
  assert.equal(scriptText("src/App.svelte", source), "\nconst value = 1;\n");
});

test("a component script closes when the end tag carries attributes", () => {
  const source = "<script>\nconst value = 1;\n</script\t\n bar>";
  assert.equal(scriptText("src/App.vue", source), "\nconst value = 1;\n");
});

test("multiple component scripts are joined for parsing", () => {
  const source = [
    "<script>",
    "const first = 1;",
    "</script>",
    "<script context=\"module\">",
    "const second = 2;",
    "</script>",
  ].join("\n");
  assert.equal(scriptText("src/App.svelte", source), "\nconst first = 1;\n\n\nconst second = 2;\n");
});

test("an Astro frontmatter block wins over script elements", () => {
  const source = [
    "---",
    "const frontmatter = 1;",
    "---",
    "<script>const client = 2;</script>",
  ].join("\n");
  assert.equal(scriptText("src/Page.astro", source), "const frontmatter = 1;");
});

test("a file without a component script is parsed whole", () => {
  const source = "export const value = 1;\n";
  assert.equal(scriptText("src/app.ts", source), source);
});
