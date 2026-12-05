export type FeaturePreview = "delta" | "scan" | "clean" | "receipt" | "ci" | "agents";

export interface SiteFeature {
  label: string;
  description: string;
  preview: FeaturePreview;
}

/** Core product capabilities shown in the header Features menu. */
export const SITE_FEATURES: SiteFeature[] = [
  {
    label: "Orphan delta",
    description: "Code this branch killed, anywhere.",
    preview: "delta",
  },
  {
    label: "Scan",
    description: "Every candidate, with evidence.",
    preview: "scan",
  },
  {
    label: "Verified cleanup",
    description: "Batches checked before commit.",
    preview: "clean",
  },
  {
    label: "Receipts",
    description: "Proof you can re-check.",
    preview: "receipt",
  },
  {
    label: "CI gates",
    description: "Fail only on newly dead code.",
    preview: "ci",
  },
  {
    label: "Agent toolkit",
    description: "Skill, hooks, and read-only MCP.",
    preview: "agents",
  },
];
