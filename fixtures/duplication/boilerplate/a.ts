import { readFileSync } from "node:fs";
import { join } from "node:path";
import { strict as assert } from "node:assert";

export function alpha(root: string) {
  return readFileSync(join(root, "alpha.txt"), "utf8");
}
