# How it works

This is the algorithm and internals guide. For the user-facing catalogue, read
[features.md](features.md); for crate/package boundaries, read
[architecture.md](architecture.md).

## The pipeline at a glance

| Phase | What happens |
| --- | --- |
| A — Inventory | Discover files, hashes, config, workspace layout; sorted and deduplicated |
| B — Parse | `oxc` parse, then a per-file semantic summary (no AST retained) |
| C — Resolve | Relative, tsconfig alias, workspace, package export, and barrel resolution |
| D — Graph | Module + symbol graph, edges with certainty (`certain`/`probable`); unknown edges are recorded separately |
| E — Entries | Seed liveness from framework, package, test, and config conventions |
| F — Reachability | Multi-source BFS with witness parent pointers |
| G — Candidates | Live set, dead set, proof traces |
| H — Snapshot | Deterministic serialization + content-addressed cache |
| I — Delta | `live(base) − live(head)` |
| J — Trigger | Lost witness + changed edge attribution |
| K — SCC | Tarjan condensation of cyclic groups |
| L — Cascade | Closure over the SCC DAG, stopping at every safety boundary |
| M — Impact | Files, lines, routes, bytes |
| N — Partition | Conflict graph + greedy coloring + batch cap |
| O — Blast radius | Split or refuse oversized/risky batches |
| P — Patches | Materialize deletion edits |
| Q — Verify | Host: baseline → apply → check → compare |
| R — Bisect | Split failures, isolate the culprit, retry the remainder |
| S — Receipt | Content-addressed proof for each batch |

A–H run once per snapshot. I–P run on the base/head pair. Q–S run in the
TypeScript host. The engine and host only exchange JSON through
[`schemas/`](../schemas/).

## Data model

The graph works with **stable string keys** — `file#name` for symbols and
normalized paths for files — so snapshots remain comparable across processes.
No pointer addresses, hash-map iteration order, or timestamps enter a key.

- Records: `FileRecord` (path, content hash, parse status, module kind, package,
  generated flag, lines), `SymbolRecord` (key, name, kind, file, span, exported,
  entry, public API, generated, type-only, lines), `ModuleRecord` (specifiers,
  resolved targets, unresolved and external specifiers, and type-only
  references, including runtime re-export and export-all sources),
  `EntryRecord`, `EdgeRecord`, `UnknownRecord`, `WitnessRecord`, `ProofRecord`,
  `Span`.
- Storage: record vectors plus `BTreeMap` indexes for lookup. During reachability,
  adjacency is held in `HashMap`s with sorted adjacency lists and a `HashSet` +
  `VecDeque` worklist; results are rebuilt as sorted `BTreeSet`s for the snapshot.
- Snapshot: sorted files, symbols, modules, entries, edges, and SCCs, plus live
  and candidate keys, `unused_files`, `internal_only`, witnesses, proofs,
  unknowns, diagnostics, and `graph_hash` (BLAKE3 over canonical JSON). The cache
  key hashes `ANALYSIS_VERSION`, the snapshot schema, tool and protocol versions,
  config hash, resolver hash, and every file hash.

### Edge certainty

`EdgeRecord.certainty` is `certain` or `probable`. Static imports and re-exports,
references, JSX uses, and literal dynamic imports are `certain`; glob matches and
other bounded dynamic edges are `probable`.

Non-local access is recorded separately as an `UnknownRecord` with a scope —
`module` (one file's exports), `package`, or `repo` — not as a normal edge. The
reachability pass widens the live set for each unknown: module scope makes that
module's exports live, package scope makes that package's symbols live, and repo
scope makes every symbol live. A widened symbol is seeded into the queue like an
entry so its own references stay live. A dynamic value that cannot be placed
widens instead of guessing.

## 1. Inventory, parse, resolve

Inventory normalizes paths to `/` separators and records content hashes. Parsing
uses `oxc` and keeps only summaries: declarations, spans, imports/exports,
directives, JSX uses, dynamic forms, component props, enum/class/namespace
members. A variable symbol records both its statement span and its exact
declarator span, so `export const a = 1, b = 2` can distinguish removing `a`
from removing the whole statement. A parse failure is a diagnostic; **unparsed
files never yield candidates**. Generated files and public API surfaces are
recorded and excluded by policy (generated symbols become candidates only
under the `includeGenerated` opt-in).

A module that binds the same exported name twice through aliases, re-exports,
or a declaration shadowed by an alias gets a `duplicate_export` diagnostic.
Declaration overloads are exempt: repeating a function signature is legal
TypeScript, so the check runs only where an alias would overwrite an existing
export binding. `export *` collisions are left to the resolver instead of
being guessed from source order.

An importer that names an export through `export * from "./m"` has an edge to the
declaration itself. The barrel keeps every other export of `./m` only when its
whole export list is observable: it is an entry or public API, it is used as a
namespace or loaded dynamically, or an imported name does not resolve. That
state passes through nested `export *` barrels.

Framework components are not opaque: the leading Astro frontmatter and every
`<script>` block in a `.vue`, `.svelte`, or `.astro` file are parsed in place,
so their imports and declarations keep the real component byte offsets while
the template stays uninterpreted. Script declarations remain live with an
imported component, because the template may read any of them. `.d.mts` and
`.d.cts` are public declaration surfaces like `.d.ts`.

Resolution is filesystem-backed through `oxc_resolver`, then capped by the
analyzed file set: nearest `tsconfig.json` discovery with `extends` chains and
project references, tsconfig `paths`/`baseUrl`, workspace packages and
symlinks, `package.json` `exports`/`imports` including wildcard and nested
conditional targets, TypeScript extension aliases (`.js` to `.ts`, `.jsx` to
`.tsx`, `.mjs` to `.mts`, `.cjs` to `.cts`) through one shared table used by
both the oxc path and the lexical fallback behind root-relative, tsconfig
alias, and workspace resolution, barrel chains, and platform
variants (for example Metro's `ios`/`android`/`native` order). The repository
walk collects source files, `tsconfig*.json`, and `package.json` manifests in
one pass, so the resolver does not traverse the tree again. A target outside
the analyzed set stays external or unresolved instead of entering the graph,
and unresolved specifiers are recorded, never silently dropped.

`node_modules/<name>` for a workspace package is served from that package's own
directory, so a shared `@acme/tsconfig` resolves the same way in a commit tree,
in a checkout without an install, and in an installed one. When another
`extends` target or project reference does not exist, only that dependency is
ignored: the config's own `paths` still apply and a `missing_tsconfig_base`
diagnostic names what was skipped.

## 2. Entries: what keeps code alive

Liveness is seeded from all of these, not just from static `main` functions:

- package public surface (`exports`, `main`, `bin`, index barrels, declaration
  files);
- framework conventions — Next.js App/Pages Router files, React roots,
  middleware, instrumentation, server actions, route segment config, and the
  equivalent conventions of other supported routers and tooling;
- Nuxt auto-imports — a component, composable, or utility in a scanned
  directory whose name appears in another file of the Nuxt package;
- config and test modules named by manifests or explicit config;
- every symbol widened by an unknown scope.

Framework rules are gated on the owning package declaring the dependency, so a
`pages/` directory in a React-only package does not accidentally stay live.
Framework-invoked *exports* are scoped per file type: a Next.js `generateMetadata`
is live on a page, but a copy on an unrelated module remains analyzable.

## 3. Reachability and witnesses

```text
entries = all entry records, sorted by symbol key
queue = every entry symbol, plus symbols widened by an unknown scope
mark each seeded symbol live
while queue not empty:
    s = dequeue()
    for edge in outgoing(s) sorted by (target, kind):
        if not live[edge.target]:
            live[edge.target] = true
            parent[edge.target] = (edge.source, edge.kind)
            enqueue(edge.target)
```

The BFS traverses every recorded edge (`certain` and `probable`), while
`unknowns` widen the seed set; widening never changes the reachability rule, so
a live export's helpers stay live too. Parent links are enough to reconstruct a
shortest witness path from an entry. Key invariants:

- every live symbol has a witness (a shortest path from an entry);
- every witness is a valid path and shortest in edge count;
- no entry, no unparsed symbol, and no public API symbol is a candidate;
- a named or default import is credited by the symbols that reference the
  binding, not by the importing module: a module that imports a helper but only
  uses it from dead code does not keep the helper live;
- an enum read through a member (`Status.Active`, including a qualified type
  name) also credits the enum from its module, so a read from a dead type alias
  does not make the exported enum a deletion candidate;
- a dead named re-export alias is reported even when its target is dead;
- a referenced type-only import is credited from its importing module, so a
  barrel type alias named by a dead declaration in a live file stays live
  (the file is still typechecked); a value import referenced only by dead
  code is not credited this way and stays a candidate;
- a decorated class is never a candidate: framework machinery may
  instantiate it without any static reference, so it abstains like a
  public-API symbol (a plain unused class beside it still reports);
- an unused file is reported only when no entry names it, no other module edges
  into it, its module symbol is dead, and it parsed successfully.

For every candidate the engine records a **proof trace**: the symbol, incoming
and outgoing edges, and the reason it is not live (`no witness from any entry`,
`no witness; isolated symbol`, `blocked by public API`, `blocked by generated
file`). It is
an auditable record of the abstraction, not a formal theorem. Use
`shrike proof <symbol>` to inspect one.

## 4. Dynamic edges

Dynamic access is the main source of false positives, so it is handled from
most to least precise:

| Form | Scope | Effect |
| --- | --- | --- |
| literal `import()` / `require()` | module | `certain` edge to the target |
| static prefix: template, concatenation, `path.join(__dirname, ...)` | directory | `probable` edges to all matches |
| computed specifier that ends in a data extension (`.json`, `.css`, `.svg`) | none | no module can match, so nothing widens |
| `window[name]` and its aliases | package | declarations of script files are live; an ES module's are not on the global object |
| `import.meta.glob`, `require.context` | glob / directory | all matched modules' exports live; excludes honored |
| literal namespace member reads, destructuring, `.then` callbacks | export names | narrow to the actually accessed names |
| template-prefix destructure / namespace member reads | export names in each matched module | narrow per matched module, like the literal form; widening shapes (rest, bare returned member, side-effect only) stay widened |
| static worker / worklet URL | module | live module edge |
| root-relative worker URL naming a served file (`register("/sw.js")`) | served file | `worker` edge to the analyzed `public/` file; other runtime URLs create no edge and widen nothing |
| `eval` / `new Function` | file | every symbol in the file is live |
| computed access or non-literal dynamic import | package → repo | widen; repo scope blocks deletion |

A dynamic edge leaves from the declaration that contains the call. A `require`,
worker, glob, or template in a top-level variable initializer runs when the
module is evaluated, so that edge leaves from the module instead.

An access that cannot be bounded from source can be bounded by the project:

```ts
export default {
  dynamicTargets: [{ file: "src/plugins.ts", targets: ["src/plugins/*.ts"] }],
};
```

`file` and `targets` are repository-relative globs. The access then links to the
exports of those modules and widens nothing. An entry whose targets match no file
is reported and ignored, so a typo cannot remove the protection. Without an entry,
the `unbounded_access_hides_candidates` diagnostic says how many symbols the
access keeps alive that no entry reaches.

A pattern that cannot be placed resolves to repo scope rather than guessing.
Bundler globs follow the importer: `./` and `../` are relative to the importing
file, `/` is repo root, and tsconfig aliases resolve through the same map as
static imports.

## 5. Snapshots and the orphan delta

A snapshot is serialized once per commit. The host asks the engine for the
base snapshot from the commit's tree in the Git object database, so a branch
comparison does not add a second checkout. Only a shallow or promisor clone
that lacks the objects materializes a temporary worktree, prints that fallback
on stderr, and continues; base suppression comments and guard comparisons read
the same commit tree through the `sources` command.

For a `scan`, the engine writes a lean projection by default: the snapshot
keeps hashes, candidates, unused files, internal-only exports, diagnostics, and
the candidate symbols and files needed to render evidence. Edges, witnesses,
proofs, SCCs, the live set, and non-candidate symbols are omitted unless the
host requests `includeGraph` (`--with-graph`, or `--cleanup`). The engine also
adds a compact `dependencyInput` projection with a declared
`dependencyInputBytes` field (a fixed-width hex byte length). The host reads
that field from a bounded response suffix and splices the snapshot without
decoding or re-encoding it; a response without the field falls back to a full
decode. Both shapes are declared in `schemas/protocol.schema.json`. That
projection is engine→host plumbing: CLI JSON never emits it (or its
byte-length field), and the lean CLI payload empties the duplicated snapshot
arrays (files, symbols, modules, entries, edges, SCCs, live set, witnesses,
proofs, and snapshot candidates), leaving hashes, diagnostics, unused
files, and internal-only exports beside the top-level candidate list.
`--with-graph` CLI output keeps the full snapshot, still without the
internal projection.

`delta` sends `includeGraph: false` to `analyze` on both sides. It only needs
candidate symbols and their files to scope added-suppression warnings, so the
engine returns the same lean projection and caches it in a separate
`analyze-lean` sidecar. The delta itself is still computed from the binary
snapshot handles. A lean snapshot is never sent back inline: if the cache was
not writable, both sides are re-analyzed with the full graph, and if a snapshot
disappears before `delta`, the command fails closed instead of comparing
edgeless snapshots. Full `analyze` requests keep the complete graph for
commands that build plans, guard reports, or cleanup projections.

An `analyze` response also carries a `snapshotKey` when the engine persisted or
read the whole binary snapshot. The host passes `{ cacheDir, key }` handles for
base and head to `delta`, so two repository-sized snapshots stay in the cache
instead of being serialized into the request. Each side is chosen
independently: when build evidence augments the head snapshot in memory, the
head travels inline while the base keeps its handle. The engine reloads both
handles in parallel, verifies the cache header and schema version, and falls
back to the inline snapshots the host still holds if a cache file disappears
between `analyze` and `delta`. The handle path changes transport only: a
regression test asserts its report is byte-identical to the inline path.

Dependency evidence is filesystem-only, so the host starts its bounded
dependency walk when it sends the scan request and reuses the cached directory
listings and per-path config/development flags when the response arrives. That
walk overlaps engine analysis instead of extending the post-response critical
path. The published launcher also enables Node's on-disk compile cache before
loading the bundle, so repeat CLI starts skip recompiling it; a missing or
read-only cache directory only falls back to normal compilation. The delta is
then:

```text
assert comparable(base, head)
orphaned = live(base) − live(head)
```

**This is not "all dead code at head".** It is code that was live at the base,
is not live at the head, is not an entry or public API at head, and whose files
parsed at both commits. Pre-existing debt is a `scan` concern, not a delta
finding. Comparability requires the same config hash, resolver hash, protocol
version, tool version, and snapshot schema version; otherwise the result is
`incomparable` with the changed input named.

For each orphan, the engine takes its base witness, diffs base/head edges, and
finds the first missing or changed edge on the witness path. The changed edge's
owner is the trigger (for example `removed-import`). If no single edge explains
it, the closest changed ancestor is named and the trigger is `indirect`. A
no-op change produces an empty delta.

Edge cases are explicit: different config → `incomparable`; missing base
snapshot → fail closed; dirty tree → refused unless `--allow-dirty` (the hook
sets it and marks its brief `dirty`); renamed export →
old name is the delta with the removed import/re-export as trigger (the
`renamed-export` fixture asserts `removed-import`); a barrel dropping a re-export →
underlying symbol is orphaned if no other path keeps it live; cycles → SCCs are
recorded in the snapshot, and their dead symbols are handled by the candidate
closure rather than deleted one at a time.

The delta JSON carries base/head commits, `newlyDead` items with their
`lastWitness` and trigger, `newlyDeadFiles`, cascade totals, and batches. See
[`schemas/delta.schema.json`](../schemas/delta.schema.json).

## 6. SCCs, cascade closure, impact

The graph pass computes SCCs with an iterative Tarjan implementation and stores
them (sorted) in the snapshot for diagnostics and proof. Deletion units are
declaration file groups joined by re-export edges, not SCCs.

Cascade closure starts from the delta's newly dead symbols and walks **reverse
edges**: any candidate symbol that referred to a dead symbol joins the closure,
and the walk repeats to a fixed point. Live symbols, entries, public API
symbols, generated files, and non-candidates are never added — the reachability
pass has already excluded them — so a component and its exclusive helper are
removed together instead of leaving a dangling import.

Impact reports symbols, files touched, line estimates from the orphan spans
(not whole-file line counts), affected routes, and bytes from build evidence
only. Shared chunks are attributed once; a single double-counted "total bytes
saved" is never reported.

## 7. Batches

The plan groups selected declarations by file, then attaches every dead named
re-export to its target declaration, transitively through barrel chains. This
keeps a declaration with its same-file users and with every dead specifier that
names it, without merging every target of a large barrel into one batch. Units
are sorted and packed into batches under `maxSymbols` (default 250) and
`maxFiles` (default 100); adding the next unit would exceed either cap flushes
the current batch and starts a new one. A declaration file is never split
across batches; a barrel file can contribute specifiers to several batches.
Before packing, units joined by an edge whose endpoints are both selected
(a dead importer and its dead importee) are linked into one deletion-closure
group, so intermediate checks do not fail on cross-batch dead→dead imports.
Batch order is deterministic, and the delta summary uses the same unit packing.

`shrike.config.ts` also exposes `batchPolicy.maxLiveGraphPercent` (default 5)
and `allowOversized` (default false); both are recorded in the plan and receipt
policy. The enforced caps today are the symbol and file limits. Blocked symbols
(public API or generated) are listed in the plan rather than batched.

## 8. Verified deletion

For the plain worktree flow the engine owns this loop (`cleanLoop` op:
prepare, worktree, baseline, batches, bisect, commits, receipts); the
host's TypeScript loop is the fallback for richer flows (build evidence,
`--with` analyses, session, in-place, and PR flows), and both paths share
the engine's `apply`/`measureDeletion`/`verifyBatch` ops. The part no
analyzer can prove is still:

```text
baseline → apply → check → compare → revert-or-keep
```

1. **Baseline** — record HEAD, dirty state, commands, working directories,
   environment, exit codes, durations, failure signatures, and tool versions.
   Valid for one head commit and one check set.
2. **Apply** — worktree mode by default (`git worktree add`); the new worktree
   links the main checkout's workspace `node_modules` installs so project
   checks run with the same dependency tree, and refuses to run if a link is
   missing. `--in-place` is explicit and refuses a dirty tree without
   `--allow-dirty`.
   Each batch restores the tree and re-analyzes it before editing, so a file
   that contributes symbols to more than one batch is patched with current
   byte offsets rather than the plan-time spans. The loop then applies the
   engine's byte-exact edits (`apply` op; the fallback path uses `edits`
   ranges) for that batch: the engine reparses
   each affected file and returns non-overlapping UTF-8 ranges for whole
   statements, individual declarators and their separating commas, named
   import and re-export specifiers, and local export clauses. The engine
   applies its own ranges and rejects the batch if the edited file does not
   parse; the host checks the ranges against the analyzed bytes and writes
   only after every file passes. When every symbol of a file is deleted and
   its module is not live for side effects, the whole file is removed;
   an unused file that declares nothing is left in place and reported as held,
   because passing checks are no evidence about a file with only side effects,
   and so is everything it imports;
   deleting the only specifier of a re-export statement removes the statement
   instead of leaving `export { }`. Import bindings are matched to deleted
   symbols through the resolved module edges: a platform-neutral import loses
   a specifier only when every resolved variant is deleted, a namespace import
   survives a partial module deletion, and `export * as ns from "./m"` is
   removed with its alias.
3. **Check** — tiers: fast (typecheck, lint) for hooks, standard (+test) for
   local, full (+build) for CI/PR. Commands come from project scripts or
   `shrike.config.ts`; the verifier does not guess when config supplies one.
   When every check is a static tool (typecheck, lint, format), nothing loaded
   the code, so `clean` and the PR body say to build or test before merging.
4. **Compare** — against the baseline, not against zero: pass/pass → `pass`,
   pass/fail → `improvement`, fail/same signature → `known-failure` (recorded
   but **not** verified: the batch is reverted unless
   `--accept-baseline-failures` explicitly accepts the downgrade),
   fail/different signature → `new-failure` (blocks), timeout/pass →
   `timeout` (blocks). A skipped required check is `skipped` and is likewise
   never reported as verified. A failure on rerun then pass is `flaky`.
5. **Revert or keep** — required regressions revert the batch; a batch with
   more than one unit is bisected by half, the culprit isolated, and the
   remainder retried. If both halves pass but the full batch fails, it is an
   `interaction-failure` and the whole batch is reverted. A bisection that
   cannot isolate a culprit quarantines that batch (culprit symbols named)
   and later batches still run; the run exits `3` when any batch was
   rejected or quarantined, even if others verified. A failed revert exits
   `5` and prints the exact recovery command; the tree is never left
   half-applied.

Failure signatures normalize check output by stripping timings, ANSI, and temp
paths while keeping error type, message, file, line, and test name, then hashing
with SHA-256 (`sha256:`). A flaky check does not block but is recorded.

Exit codes: `0` clean, `1` findings, `2` usage/config, `3` verification failed
for at least one batch (rejected batches reverted/quarantined; partial
success still exits `3`), `4` could not run, `5` revert failed.

## 9. Receipts

A receipt records base/head commits and graph hashes, plan and batch hashes,
symbols/files/lines/patches, each check with baseline status and reruns, the
outcome (`verified`, `rejected`, `known-failure`, `skipped`, `flaky`, `error`,
`revert-failed`, `interaction-failure`), rejected sets with failure signatures,
build evidence status and hash, environment, and policy. The receipt ID derives
from a SHA-256 hash of the canonical receipt, excluding `createdAt`, `id`, and
`contentHash`. Output is redacted
before it reaches the receipt. See
[`schemas/receipt.schema.json`](../schemas/receipt.schema.json).

## 10. Cleanup candidates and deletion coverage

Every analysis that can lead to a cleanup decision projects into one candidate
record: stable ID, kind, subject, confidence, supporting evidence, gaps, action,
impact, risk, and verification plan. Confidence is derived from evidence, not
from a score: `proven` requires complete supporting evidence and no material
gap, `strong` and `probable` add named gaps, and `blocked` means an unknown
edge, contradiction, or policy prevents deletion. A new analysis can add
evidence or suppress a candidate; it cannot authorize a deletion by itself.

The projection covers more than reachability. An unused dependency becomes
`remove-dependency`; a one-sided dependency becomes `misplaced-dependency` with
the `move-dependency` action, which changes the manifest section without
removing the package. `--with flags` turns a literal-constant guard with an
exact span into `stale-flag`/`remove-flag-branch`, while a dynamic or unproven
flag stays `blocked` with a `flag-unproven` gap. A literal test needs no flag
analysis: the parser records `if (false)` without an alternate and the alternate
of `if (true)` as `dead-branch`/`remove-branch` with an exact removal span. A
literal test that would require rewriting a live branch is not reported.
`shrike clean --branches` applies those spans in a worktree and verifies the
result; a span that no longer matches the file is skipped, never applied. A
base/head delta adds `guard-and-go`/`remove-guarded-code` for a symbol that was
live in the base and is retained behind a new guard; it replaces the generic
unused-export candidate for the same subject.

After each batch, the verifier compares the patch with the planned spans:

- `incomplete-deletion` when fewer than 95% of planned lines were removed.
- `guard-and-go` when planned lines survive behind a new guard or fallback.
- `out-of-scope-deletion` when the patch removes lines outside the plan.
  Import rewrites and blank lines inside a hunk that removes a planned line
  are collateral, not out-of-scope; any remaining out-of-scope lines are
  named individually instead of failing the whole verdict.

The receipt records `plannedLines`, `removedLines`, `retainedLines`,
`addedLines`, `outOfScopeLines`, and the verdict. `requireRemovalAssertion`
adds a generated after-state check that the removed declaration is absent.
Coverage and type-aware evidence are optional: positive coverage blocks a
candidate, absence is `unknown`, and a checker-confirmed live semantic
reference blocks. A same-named identifier in another scope or module is not a
reference. The default analysis path loads neither package.

## 11. Build-graph evidence

Optional, never a hard dependency. `next analyze export` (Next.js 16.4+) emits
Turbopack JSONL; the parser streams it into module, chunk, route, and
client-reference indexes. Paths are normalized: Turbopack `[project]/` prefixes
and proxy modules are unwrapped, loaders/query suffixes stripped, dependencies
and emitted assets classified as non-project, and remaining project modules
matched by exact path then longest suffix.

`joinCoverage = matched project modules / all project modules`. Full evidence
needs ≥ 0.95; 0.80–0.95 is partial; < 0.80 cannot confirm but may still suppress.

| Verdict | Effect |
| --- | --- |
| `present` in a client chunk on a live route | **Suppress** deletion (mandatory) |
| `server-only` | weaken; still needs source proof and a server check |
| `absent` from every joined chunk | **Confirm**, advisory only |
| `unknown`, `stale`, `malformed`, `unsupported`, `build-failed`, `none` | static-only with a recorded status |

If the build shows a module used that the static graph missed, the engine adds
a `build` edge from the nearest importer and re-runs reachability. Build edges
can only add liveness, never prove death. Byte impact is reported per route and
as `sharedBytes` separately; shared chunks are never double counted. The
fallback matrix (including `--require-build-evidence`, which turns statuses
other than `full` or `partial` into exit 4) is exercised by the build-graph
fixtures.

## 12. Determinism and caching

Determinism is enforced by sorting: files by normalized path, symbols by
`(file, span start, kind, name)`, edges by `(source, target, kind, certainty)`,
entries by key, BFS adjacency by target, SCCs by minimum symbol, batches by
impact then minimum symbol. Parallel parse results are merged in file order.
No hash-map iteration order, host paths, or timestamps reach artifacts. Graph
and snapshot hashes use BLAKE3 (`blake3:`); receipt content hashes use SHA-256
(`sha256:`). CI runs the same analysis twice and diffs the JSON.

The snapshot cache key hashes the analysis version, snapshot schema, tool and
protocol versions, config, resolver, and file hashes. **Any change to analysis output must bump `ANALYSIS_VERSION` in
`crates/shrike-engine/src/cache.rs`**, otherwise a stale snapshot can survive.

The engine reads newline-delimited JSON in a loop and exits on stdin EOF.
`shrike-engine serve` selects that loop explicitly; no argument keeps the same
loop for one-shot callers, and a `shutdown` request ends it after its response.
The CLI keeps one engine process for the whole invocation and serializes
requests on it, so a report that analyzes a base and head and then asks for a
delta, guard, and cleanup starts the engine once.

`shrike-engine daemon --socket <path>` serves the same protocol on a Unix
domain socket, with one thread per connection. A resident client keeps the
engine warm across invocations: repeated warm `delta` requests skip process
startup, snapshot lookup, and sidecar decoding. The socket is created with mode
`0600`; a live daemon refuses to be replaced, and a stale socket is removed on
the next start. Request ids match
`^req_[A-Za-z0-9_-]{1,64}$`. If the process crashes or times out, the pending
request fails closed and the next request starts a fresh process; stdout
carries protocol frames only and diagnostics stay on stderr.

Set `SHRIKE_ENGINE_SOCKET=<path>` to make the CLI send its engine protocol
requests over that socket instead of spawning a per-invocation engine. A
missing or closed socket fails the request closed with the path and the daemon
start command in the error; the next request reconnects. Leave the variable
unset for the default one-process-per-invocation behavior.

`node benchmarks/daemon.mjs --files 10000 --runs 30` measures the engine
request itself: on this machine warm `delta` medians fell between 0.39 ms and
0.68 ms against a 362.5 ms process-per-request baseline, a 534-935x speedup
with byte-identical responses. The same warm CLI `delta` over 10,000 files fell
from roughly 23 s to about 0.76 s once both sides used the lean analyze
projection and suppressions were scoped to newly dead files. The remaining
cost is two analyses, Node startup, Git metadata, and source reads; the engine
delta itself is under a millisecond. Use the daemon number for the protocol
operation and the CLI number for end-to-end command latency.

A persistent session also keeps parsed file summaries in memory, keyed by the
cache directory and the same content-addressed shard key as the postcard
cache. Consecutive commands for one checkout therefore skip both parsing and
shard reads. Workspace manifests come from the engine's bounded `manifests`
walk, so the host does not repeat the directory traversal. The LSP server holds
one warm engine session and re-runs `scan` plus `cleanup` on debounced edits
instead of spawning a new CLI process.

Whole-snapshot entries are stored at
`.shrike/cache/snapshots/<key>.bin`. The payload is a postcard-encoded mirror
that always writes fields JSON may omit (`deadBranches`, `declaratorSpan`, and
optional diagnostic spans); a skipped field would shift every following byte
in a non-self-describing stream. One JSON header line records the cache format,
snapshot schema version, and payload length, so `shrike cache verify` can
detect truncation without a postcard decoder. Corrupt, truncated, or
version-mismatched files are misses and are rebuilt from source.

Warm responses also reuse serialized result bodies. `analyze` stores its full
result at `<key>.result.json` and `scan` stores the lean projection at
`<key>.lean.json`, each behind a BLAKE3 payload check. A warm command serves
those bytes verbatim, so it skips snapshot decoding and result serialization
entirely. `delta` keeps a report sidecar keyed by the tool version, both
snapshot keys, the refs and commits, and the dirty flag; an unchanged
comparison is one file read. The sidecars are cache, not truth: a corrupt or
stale body is a miss and the engine rebuilds the response from the snapshot.

Whole-snapshot misses are backed by a packed per-file summary cache at
`.shrike/cache/v<ANALYSIS_VERSION>/summaries.pack`. A summary key covers the
analysis version, the summary wire layout, the source profile (extension), and
the source content hash, but not the path: a rename or a second file with
identical bytes can reuse the entry. The cached record stores an empty path and
is relocated when it is loaded. The pack is read once per run; misses are
parsed in parallel, merged into the pack, and written with one atomic rename.
When the whole snapshot misses, only files whose summary entry is absent are
read and parsed; corrupt or mismatched entries are discarded and rewritten.
The cache is always optional, so a read-only checkout still analyzes.

A run that stores a new snapshot also evicts old entries. The eight most
recently used snapshots stay, and older ones stay while the directory is under
512 MB; a snapshot and its sidecars are one entry. The summary pack is reduced to
the current files once it holds more than four versions of each, and only one
other analysis version is kept. A removed entry is a miss, never an error. Set
`SHRIKE_TIMING=1` to report `summary_hits` and `summary_misses` alongside the
other phases.

`analyze` accepts an optional `gitCommit` object id and then reads that commit's
tree and blobs directly from the Git object database. Discovery, committed
`.gitignore` files, `tsconfig`/`jsconfig`, workspace manifests, and module
resolution all read the historical tree; untracked files and an installed
`node_modules` on disk are not consulted. Missing objects, as in a shallow or
promisor clone, fail with the `git_objects_missing` error so the host can fall
back to a checkout instead of silently dropping files.

The first analysis of a commit also writes
`.shrike/cache/v<ANALYSIS_VERSION>/commits/<key>.bin`, which points the commit's
tree id and the configuration at the snapshot. A warm commit analysis reads the
commit and that pointer, never a blob. The tree id covers every file under the
root; a `tsconfig` base above the root is on disk, so the pointer also records
its size and mtime and is ignored after a change.

Opt-in analyses are cached separately under
`.shrike/cache/analyses/<analysis>/<hash>.json`. The key covers the cache
layout version, the analysis name and its own `*_ANALYSIS_VERSION`, the input
graph hash, and the serialized options. A missing or corrupt entry recomputes
and never changes the answer. Change a detector's rules and bump its crate
version, not `ANALYSIS_VERSION`, unless the snapshot itself changed.

See [testing.md](testing.md) for the determinism gate and cache
troubleshooting.

## Worked example: removed caller

```ts
// before: app/invoices/page.tsx imports InvoiceCard, which imports formatInvoice
// after: the PR removes the InvoiceCard import and deletes its only usage
```

1. Base snapshot: `formatInvoice` is live with witness
   `page#default → InvoiceCard → formatInvoice`.
2. Head snapshot: that path is gone and no other edge reaches the symbol.
3. Delta: `formatInvoice` is `newlyDead`, trigger `removed-import` owned by
   `app/invoices/page.tsx`, with the lost witness attached.
4. Cascade: `formatCents`, used only by `formatInvoice`, joins the closure; the
   whole `src/lib/currency.ts` file becomes removable.
5. Batches: closure symbols are grouped into re-export units and packed into
   no-overlap batches under the symbol/file caps.
6. Verification: batch 1 is applied in a worktree, typecheck/lint/test/build run
   against a baseline, pass → keep + receipt; a regression would bisect, revert
   the culprit, and retry the rest.

## Complexity

| Stage | Cost |
| --- | --- |
| Parse / resolve | O(source bytes) / O(specifiers), parallel by file |
| Graph, reachability, SCC, cascade, delta | O(symbols + edges) each |
| Cascade / batching | O(symbols + edges) reverse walk; O(symbols log symbols) sorting/grouping |
| Bisection | O(log batch × check cost); checks dominate |

Budgets and the benchmark harness are in [testing.md](testing.md). The key
invariants to preserve when changing any stage: no declaration file split
across batches, no declaration split from its dead re-export specifiers, no
entry or public API deletion, no unknown scope pruned, and a complete receipt
or no `verified` outcome.
