import { usedEval } from "./eval";
import { usedFunction } from "./function";
import { usedStatic } from "./static";

test("dynamic code blocks its own file only", () => {
  usedEval();
  usedFunction();
  usedStatic();
});
