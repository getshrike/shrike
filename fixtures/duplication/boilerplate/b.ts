import { readFileSync } from "node:fs";
import { join } from "node:path";
import { strict as assert } from "node:assert";

export function beta(value: number) {
  const next = value + 1;
  return next * 2;
}
