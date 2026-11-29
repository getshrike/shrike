import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";

import type { ReceiptRemovalAssertion } from "@shrike/receipts";

/**
 * Removal assertions are a generated after-state check for high-risk batches.
 * They assert the planned declarations are absent, including under a guard.
 * The script lives under `.shrike/` and is recorded in the receipt, never
 * committed to the project.
 */
export function createRemovalAssertion(
  workingRoot: string,
  batchId: string,
  symbols: string[],
): ReceiptRemovalAssertion {
  const path = join(workingRoot, ".shrike", "assertions", `${batchId}.mjs`);
  const entries = symbols.map((symbol) => {
    const hash = symbol.indexOf("#");
    return {
      file: hash === -1 ? symbol : symbol.slice(0, hash),
      name: hash === -1 ? "" : symbol.slice(hash + 1),
    };
  });
  const script = `import { readFileSync } from "node:fs";
const entries = ${JSON.stringify(entries)};
const failures = [];
for (const entry of entries) {
  if (!entry.name || entry.name === "__module__") continue;
  let text = "";
  try {
    text = readFileSync(entry.file, "utf8");
  } catch {
    continue;
  }
  const pattern = new RegExp("(?:^|[^A-Za-z0-9_$])" + entry.name.replace(/[.*+?^\${}()|[\\]\\\\]/g, "\\\\$&") + "(?:[^A-Za-z0-9_$]|$)");
  if (pattern.test(text)) failures.push(entry.file + "#" + entry.name);
}
if (failures.length > 0) {
  console.error("removal assertion failed: " + failures.join(", "));
  process.exit(1);
}
`;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, script, "utf8");
  return {
    command: `node ${relative(workingRoot, path).split("\\").join("/")}`,
    script,
  };
}
