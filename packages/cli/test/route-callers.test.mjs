import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { analyzeRouteCallers, routeHelpers } from "../src/route-callers.ts";

function workspace(t, files) {
  const root = mkdtempSync(join(tmpdir(), "shrike-route-callers-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return root;
}

function snapshot(paths) {
  const files = Object.keys(paths).map((path) => ({ path }));
  const entries = [];
  const symbols = [];
  for (const [path, content] of Object.entries(paths)) {
    if (/(?:^|\/)app\/.*\/route\.ts$/.test(path)) {
      const relative = path.replace(/^(?:.*\/)?app\//, "");
      const route = `/${relative.replace(/\/route\.ts$/, "")}`;
      entries.push({
        symbol: `${path}#GET`,
        file: path,
        framework: "next-app",
        route,
      });
      for (const match of content.matchAll(/export (?:async )?function (GET|POST|PUT|PATCH|DELETE)\b/g)) {
        const method = match[1];
        symbols.push({
          key: `${path}#${method}`,
          file: path,
          name: method,
          exported: true,
          span: { start: match.index, end: match.index + 10 },
        });
      }
    }
  }
  return {
    files,
    entries,
    symbols,
    live: entries.map((entry) => entry.symbol),
    candidates: [],
    unusedFiles: [],
  };
}

test("route URL normalization strips query, hash, encoding, and trailing slash", () => {
  assert.equal(routeHelpers.normalizeRouteUrl("/api/views/"), "/api/views");
  assert.equal(routeHelpers.normalizeRouteUrl("/api/views?tab=1#top"), "/api/views");
  assert.equal(routeHelpers.normalizeRouteUrl("/api/a%20b"), "/api/a b");
  assert.equal(routeHelpers.normalizeRouteUrl("/"), "/");
  assert.equal(routeHelpers.normalizeRouteUrl("https://example.test/api/views"), null);
  assert.equal(routeHelpers.normalizeRouteUrl("//example.test/api/views"), null);
  assert.equal(routeHelpers.normalizeRouteUrl("./api/views"), null);
  assert.equal(routeHelpers.normalizeRouteUrl("/api/bad path"), null);
});

test("route patterns distinguish static, dynamic, catch-all, and optional catch-all", () => {
  const staticRoute = routeHelpers.routePatternFromSegments(["api", "views"]);
  assert.equal(staticRoute.route, "/api/views");
  assert.equal(staticRoute.dynamic, false);
  assert.equal(staticRoute.pattern.test("/api/views"), true);
  assert.equal(staticRoute.pattern.test("/api/views/extra"), false);

  const dynamic = routeHelpers.routePatternFromSegments(["(group)", "api", "[id]"]);
  assert.equal(dynamic.route, "/api/[id]");
  assert.equal(dynamic.dynamic, true);
  assert.equal(dynamic.pattern.test("/api/42"), true);

  const catchAll = routeHelpers.routePatternFromSegments(["docs", "[...slug]"]);
  assert.equal(catchAll.pattern.test("/docs/a/b"), true);
  assert.equal(catchAll.pattern.test("/docs"), false);

  const optional = routeHelpers.routePatternFromSegments(["docs", "[[...slug]]"]);
  assert.equal(optional.pattern.test("/docs"), true);
  assert.equal(optional.pattern.test("/docs/a"), true);
});

test("dead-only static callers produce an advisory orphan route", async (t) => {
  const files = {
    "app/api/views/route.ts": [
      "export async function POST() { return Response.json({}); }",
      "export async function GET() { return Response.json({}); }",
      "",
    ].join("\n"),
    "app/api/live/route.ts": "export async function GET() { return Response.json({}); }\n",
    "app/api/external/route.ts": "export async function GET() { return Response.json({}); }\n",
    "src/dead.ts": "export async function loadViews() { return fetch(\"/api/views\"); }\n",
    "src/live.ts": "export async function loadLive() { return fetch(\"/api/live\", { method: \"GET\" }); }\n",
  };
  const root = workspace(t, files);
  const snap = snapshot(files);
  snap.unusedFiles = ["src/dead.ts"];
  snap.symbols.push({
    key: "app/api/views/route.ts#POST",
    file: "app/api/views/route.ts",
    name: "POST",
    exported: true,
    span: { start: 0, end: 1 },
  });
  snap.symbols.push({
    key: "app/api/views/route.ts#GET",
    file: "app/api/views/route.ts",
    name: "GET",
    exported: true,
    span: { start: 1, end: 2 },
  });
  const result = await analyzeRouteCallers(root, snap);
  assert.deepEqual(result.orphans, [{
    file: "app/api/views/route.ts",
    route: "/api/views",
    methods: ["GET", "POST"],
    deadReferrers: ["src/dead.ts"],
    detail: "referenced only from dead code: src/dead.ts",
  }]);
  assert.deepEqual(result.diagnostics, []);
});

test("dynamic callers fail closed for matching routes and strip basePath", async (t) => {
  const files = {
    "next.config.mjs": "export default { basePath: \"/docs\" };\n",
    "app/api/dynamic/status/route.ts": "export async function GET() { return Response.json({}); }\n",
    "app/api/views/route.ts": "export async function GET() { return Response.json({}); }\n",
    "src/dead.ts": [
      "export async function loadViews() { return fetch(\"/docs/api/views\"); }",
      "",
    ].join("\n"),
    "src/page.ts": [
      "const id = \"status\";",
      "export async function loadStatus() { return fetch(`/docs/api/dynamic/${id}`); }",
      "",
    ].join("\n"),
    "src/static.ts": "export async function loadViews() { return fetch(\"/docs/api/views\"); }\n",
  };
  const root = workspace(t, files);
  const snap = snapshot(files);
  snap.unusedFiles = ["src/dead.ts"];
  snap.symbols.push(
    {
      key: "app/api/views/route.ts#GET",
      file: "app/api/views/route.ts",
      name: "GET",
      exported: true,
      span: { start: 0, end: 1 },
    },
    {
      key: "src/dead.ts#loadViews",
      file: "src/dead.ts",
      name: "loadViews",
      exported: true,
      span: { start: 0, end: 1000 },
    },
    {
      key: "src/static.ts#loadViews",
      file: "src/static.ts",
      name: "loadViews",
      exported: true,
      span: { start: 0, end: 1000 },
    },
  );
  snap.live.push("src/static.ts#loadViews");
  snap.live.push("src/page.ts#loadStatus");
  snap.symbols.push({
    key: "src/page.ts#loadStatus",
    file: "src/page.ts",
    name: "loadStatus",
    exported: true,
    span: { start: 0, end: 1000 },
  });
  // The live static caller protects /api/views even though a dead caller exists.
  assert.equal(snap.unusedFiles.includes("src/static.ts"), false);
  snap.unusedFiles.push("src/dead.ts");
  const result = await analyzeRouteCallers(root, snap);
  assert.deepEqual(result.orphans, []);
  assert.deepEqual(result.diagnostics, [
    "route-callers-incomplete: src/page.ts: a dynamic URL expression can reference routes under /api/dynamic/; static route references are incomplete",
  ]);
});

test("dynamic route patterns with dead callers stay protected with a diagnostic", async (t) => {
  const files = {
    "app/api/items/[id]/route.ts": "export async function GET() { return Response.json({}); }\n",
    "src/dead.ts": "export async function loadItem() { return fetch(\"/api/items/42\"); }\n",
  };
  const root = workspace(t, files);
  const snap = snapshot(files);
  snap.unusedFiles = ["src/dead.ts"];
  const result = await analyzeRouteCallers(root, snap);
  assert.deepEqual(result.orphans, []);
  assert.deepEqual(result.diagnostics, [
    "route-callers-incomplete: app/api/items/[id]/route.ts: dynamic route pattern /api/items/[id] cannot be proven orphan from static references",
  ]);
});
