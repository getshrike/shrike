export type FeaturePreview = "delta" | "scan" | "clean" | "receipt" | "ci" | "agents";

export type FeatureSlug =
  | "orphan-delta"
  | "scan"
  | "verified-cleanup"
  | "receipts"
  | "ci-gates"
  | "agent-toolkit";

export interface SiteFeature {
  slug: FeatureSlug;
  label: string;
  description: string;
  preview: FeaturePreview;
}

/** Core product capabilities shown in the header Features menu. */
export const SITE_FEATURES: SiteFeature[] = [
  {
    slug: "orphan-delta",
    label: "Orphan delta",
    description: "Code this branch killed, anywhere.",
    preview: "delta",
  },
  {
    slug: "scan",
    label: "Scan",
    description: "Every candidate, with evidence.",
    preview: "scan",
  },
  {
    slug: "verified-cleanup",
    label: "Verified cleanup",
    description: "Batches checked before commit.",
    preview: "clean",
  },
  {
    slug: "receipts",
    label: "Receipts",
    description: "Proof you can re-check.",
    preview: "receipt",
  },
  {
    slug: "ci-gates",
    label: "CI gates",
    description: "Fail only on newly dead code.",
    preview: "ci",
  },
  {
    slug: "agent-toolkit",
    label: "Agent toolkit",
    description: "Skill, hooks, and read-only MCP.",
    preview: "agents",
  },
];

export const featureHref = (slug: FeatureSlug) => `/features/${slug}`;

export const getFeature = (slug: FeatureSlug) => {
  const feature = SITE_FEATURES.find((item) => item.slug === slug);
  if (!feature) throw new Error(`Unknown feature: ${slug}`);
  return feature;
};
