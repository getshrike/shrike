import { formatRecord } from "./duplicate-a.ts";
import { formatEntry } from "./duplicate-b.ts";

console.log(formatRecord({ name: "one", value: 1.234 }));
console.log(formatEntry({ name: "two", value: 5.678 }));
