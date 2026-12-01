import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";

// The root changelog is the single source of truth. Read it at build time; the
// site stays prerendered and the page cannot drift from the released history.
const changelog = defineCollection({
  loader: glob({
    pattern: "CHANGELOG.md",
    base: new URL("../../../", import.meta.url),
    generateId: () => "root",
  }),
});

export const collections = { changelog };
