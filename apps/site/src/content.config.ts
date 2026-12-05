import { defineCollection } from "astro:content";
import { glob } from "astro/loaders";
import { z } from "astro/zod";

// The root changelog is the single source of truth. Read it at build time; the
// site stays prerendered and the page cannot drift from the released history.
const changelog = defineCollection({
  loader: glob({
    pattern: "CHANGELOG.md",
    base: new URL("../../../", import.meta.url),
    generateId: () => "root",
  }),
});

const blog = defineCollection({
  loader: glob({
    pattern: "**/*.md",
    base: new URL("./content/blog", import.meta.url),
  }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    pubDate: z.coerce.date(),
    author: z.string(),
  }),
});

export const collections = { changelog, blog };
