import { live } from "./live.ts";
import { liveSample } from "./__fixtures__/live-sample.ts";

export function testLive() {
  return live() + liveSample;
}
