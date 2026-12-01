import { coreValue } from "@probe/core";
import { feature } from "@probe/core/feature";
import { helper } from "#internal/helper";
import { local } from "@/local";

export default function Page() {
  return <main>{coreValue + feature() + helper() + local}</main>;
}

export const unusedWebExport = "never used";
