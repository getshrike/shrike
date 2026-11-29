import { dead } from "./dead.ts";
import { deadSample } from "./__fixtures__/dead-sample.ts";

export function testDead() {
  return dead() + deadSample;
}
