import { spawnSync } from "node:child_process";

const steps = [["spawned", ["scripts/spawned.mjs"]]];
for (const [, args] of steps) {
  spawnSync(process.execPath, args);
}
