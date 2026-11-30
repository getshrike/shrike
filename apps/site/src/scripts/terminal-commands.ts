/** Scripted commands shared by the hero and feature playback schedules. */
export const REPORT = "npx getshrike report";
export const REPORT_VERBOSE = "npx getshrike report --verbose";
export const DELTA = "npx getshrike delta --base origin/main";
export const PLAN = "npx getshrike plan --base origin/main";
export const CLEAN = "npx getshrike clean --base origin/main";
export const CLEAN_ALL = "npx getshrike clean --all";
export const RECEIPT = "npx getshrike receipt 1";
export const VERIFY = "npx getshrike verify --plan 9f2c";
export const WHY = "npx getshrike why src/lib/currency.ts#formatInvoice";
export const EVIDENCE = "npx getshrike evidence --build .next";
