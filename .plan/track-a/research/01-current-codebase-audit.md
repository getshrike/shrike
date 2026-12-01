# Track A Research 01: Current Codebase Audit

This document records the exact, file-and-line grounded audit of Shrike prior to Track A changes. Every file path, symbol name, line number, and behavior below was directly verified in the repository.

---

## 1. Fail-Open Verification & Type-Aware Gaps (Highest Priority Trust Risks)

Shrike differentiates itself from pure static analyzers via "Guard-and-Go" batch deletion and rollback. Today, three concrete gaps break that safety guarantee:

1. **Isolated worktrees lack `node_modules`**:
   - [`packages/cli/src/git.ts`](../../../packages/cli/src/git.ts#L127) (`createBranchWorktree`) creates a fresh git worktree without linking or installing `node_modules`.
   - When verification runs inside that worktree, project test runners/typecheckers often cannot resolve dependencies.
2. **Skipped test checks + `known-failure` downgrade = false `"verified"` outcomes**:
   - [`packages/verifier/src/test-impact.ts`](../../../packages/verifier/src/test-impact.ts#L142) (`selectedTestCheck`) returns `null` when test selection cannot run.
   - [`packages/verifier/src/classify.ts`](../../../packages/verifier/src/classify.ts#L52) classifies after-deletion check failures that also failed at baseline as `known-failure`.
   - [`packages/cli/src/commands/prune.ts`](../../../packages/cli/src/commands/prune.ts#L434) and [line 454](../../../packages/cli/src/commands/prune.ts#L454) can therefore commit deletions with receipt status `"verified"` even when tests did not execute or baseline was already red.
3. **`@shrike/type-aware` does global text matching instead of TypeScript semantic resolution**:
   - [`packages/type-aware/src/index.ts`](../../../packages/type-aware/src/index.ts#L141-L208) constructs a TypeScript `Program` (`tsc`) solely to collect AST files and never calls `program.getTypeChecker()` or `LanguageService.findReferences()`.
   - Instead, it walks identifiers matching `node.text === name` globally across files, treating shadowed locals or unrelated same-named properties in other modules as cross-file references (causing false blocks) while failing to trace true interface/structural dispatch accurately.
4. **UTF-8 byte offsets used directly on UTF-16 JavaScript strings**:
   - Rust `Span` offsets in `shrike-core` / `shrike-syntax` are UTF-8 byte offsets, while JavaScript strings are UTF-16 code units.
   - [`packages/cli/src/commands/flags.ts`](../../../packages/cli/src/commands/flags.ts#L88-L93) and [`packages/cli/src/commands/branches.ts`](../../../packages/cli/src/commands/branches.ts#L60-L68) slice strings directly with UTF-8 byte offsets without UTF-8-byte-to-UTF-16-index conversion (`Buffer` / byte-offset converter), corrupting slices when preceding text contains multi-byte UTF-8 characters.
5. **Ambiguous spans on multi-declarator variable statements**:
   - [`crates/shrike-graph/src/builder/files.rs`](../../../crates/shrike-graph/src/builder/files.rs#L1856) assigns a single statement `VariableDeclaration` span to individual declarators (e.g., `export const a = 1, b = 2;`), preventing surgical single-declarator removal.

---

## 2. Syntax Parsing & Semantic Scope Accuracy (`shrike-syntax` & `shrike-graph`)

Lookups in [`Cargo.toml`](../../../Cargo.toml#L1-L62) confirm the workspace pins `oxc_allocator`, `oxc_ast`, `oxc_ast_visit`, `oxc_parser`, `oxc_span`, and `oxc_syntax` at `0.90.0`, while **`oxc_semantic` is not declared anywhere in the workspace**.

Specific observed limitations:

1. **~20 redundant AST traversals per file**:
   - [`crates/shrike-syntax/src/parse/mod.rs`](../../../crates/shrike-syntax/src/parse/mod.rs#L251-L300) invokes ~20 separate AST walks/extractors per parsed file rather than one fused `Visit` pass backed by `oxc_semantic::Semantic`.
2. **Hand-rolled reference collection lacks lexical scoping**:
   - [`crates/shrike-syntax/src/parse/collector.rs`](../../../crates/shrike-syntax/src/parse/collector.rs#L1-L200) (`RefCollector`) approximates references without true lexical symbol binding, block scoping, or `catch` / parameter shadowing tracking.
3. **Import edge attribution to `#__module__` causes false live retention**:
   - [`crates/shrike-graph/src/builder/imports.rs`](../../../crates/shrike-graph/src/builder/imports.rs#L137) and [line 169](../../../crates/shrike-graph/src/builder/imports.rs#L169) wire imported references through `#__module__` nodes. When a file has one live export and one dead export/import, module reachability keeps unused imports and dead barrel targets artificially alive.
4. **Declaration and statement extraction edge cases**:
   - [`crates/shrike-syntax/src/parse/declarations.rs`](../../../crates/shrike-syntax/src/parse/declarations.rs#L1-L150) does not deduplicate TypeScript function overload signatures cleanly and drops the import edge in `export import X = require(...)`.
   - [`crates/shrike-syntax/src/parse/statements.rs`](../../../crates/shrike-syntax/src/parse/statements.rs#L244) duplicates `VariableDeclaration` references into `module_refs`.
5. **Class/Enum/Namespace member heuristics and edge cases**:
   - [`crates/shrike-syntax/src/parse/classes.rs`](../../../crates/shrike-syntax/src/parse/classes.rs#L1-L200) misattributes nested `this.x` calls inside inner classes/closures to an outer class, skips `ThisExpression` accurately, binds generic annotations like `Box<Foo>` under `"Box"`, and skips `AssignmentPattern` and `readonly` constructor parameter properties.
   - [`crates/shrike-graph/src/builder/class_members.rs`](../../../crates/shrike-graph/src/builder/class_members.rs#L1-L100), [`crates/shrike-graph/src/builder/enum_members.rs`](../../../crates/shrike-graph/src/builder/enum_members.rs#L1-L100), and [`crates/shrike-graph/src/builder/namespace_members.rs`](../../../crates/shrike-graph/src/builder/namespace_members.rs#L1-L100) document deliberate liberal abstentions and hardcoded React/Next member allowlists (`REACT_LIFECYCLE_MEMBERS`, `REACT_RUNTIME_MEMBERS`) to avoid false positives where AST scope/type data is missing.
6. **Unsupported frontend & declaration file extensions**:
   - SFC frameworks (`.vue`, `.svelte`, `.astro`) receive `ParseStatus::Skipped`.
   - Modern ESM/CJS declaration files (`.d.mts`, `.d.cts`) are unhandled in module/declaration classification.

---

## 3. Custom Module Resolution Gaps (`shrike-resolve`)

`oxc_resolver` is absent from `Cargo.toml`. Instead, `crates/shrike-resolve/` maintains custom TypeScript/Node resolution code:

- [`crates/shrike-resolve/src/config.rs`](../../../crates/shrike-resolve/src/config.rs#L1-L200) (734 lines), [`crates/shrike-resolve/src/resolver.rs`](../../../crates/shrike-resolve/src/resolver.rs#L1-L200) (448 lines), and [`crates/shrike-resolve/src/util.rs`](../../../crates/shrike-resolve/src/util.rs#L1-L46) (duplicate/unused helper code).
- **Missing TypeScript resolution semantics**:
  - Ignores `tsconfig.json` `"extends"` chains, project `"references"` (composite monorepos), per-package `tsconfig.json` resolution (uses workspace root config only), `"rootDirs"`, and `moduleResolution` variants (`bundler` vs `nodenext` vs `node10`).
  - Hardcodes `@/` and `~/` aliases to `<root>/src/`.
  - `strip_json_comments` corrupts tokens like `",}"` inside JSON string literals.
- **Missing `package.json` & extension probing rules**:
  - Ignores subpath `"imports"` (`#internal`), wildcard `"exports"` patterns in `resolve()`, and nested conditional `"exports"` objects (e.g., `import.types` vs `import.default`).
  - Extension `probe` logic omits `.mts`, `.cts`, `.jsx` -> `.tsx`, and `.cjs` -> `.cts` specifier resolution used by modern TypeScript ESM packages.

---

## 4. Whole-Repo Snapshot Cache & Git Worktree Cost

1. **Coarse-grained whole-repo cache key**:
   - [`crates/shrike-engine/src/cache.rs`](../../../crates/shrike-engine/src/cache.rs#L33) (`ANALYSIS_VERSION = "91"`) computes `snapshot_cache_key` from the entire repository `BTreeMap<String, ManifestEntry>` plus config and `resolver_hash`.
   - Modifying **1 file** invalidates the entire cached `GraphSnapshot`, forcing a full re-parse and JSON re-build across unchanged files.
   - Even on a cache hit, `shrike-engine` deserializes the full JSON snapshot and rewrites `manifest.json`.
   - Note: [`schemas/graph-snapshot.schema.json`](../../../schemas/graph-snapshot.schema.json#L24-L45) embeds `toolVersion`, `entryAdapterVersion`, `configHash`, `resolverHash`, and `snapshotHash` (`blake3`), establishing the invariant that snapshot outputs must remain deterministic regardless of internal binary per-file caching.
2. **Double worktree walk for `--base` deltas**:
   - [`packages/cli/src/session.ts`](../../../packages/cli/src/session.ts#L65) (`analyzePair`) materializes `baseCommit` on disk via `git worktree add` and runs a second full engine pass over the temporary worktree instead of reading unchanged files/blobs from Git's object database (`gix-odb`).

---

## 5. Subprocess-per-Command IPC & Host Duplication

1. **Repeated cold engine spawns**:
   - [`packages/cli/src/engine.ts`](../../../packages/cli/src/engine.ts#L185) spawns a fresh `shrike-engine` process per protocol request (6–7 separate spawns during multi-step flows like `report --base --cleanup`), piping multi-MB JSON over stdin/stdout each time.
   - [`packages/lsp/src/server.ts`](../../../packages/lsp/src/server.ts#L1-L200) shells out to the full CLI on buffer edits instead of querying a persistent warm daemon.
2. **Protocol `requestId` schema mismatch**:
   - [`schemas/protocol.schema.json`](../../../schemas/protocol.schema.json#L1-L100) defines `requestId` with regex pattern `^req_[A-Za-z0-9_-]{1,64}$` and `"additionalProperties": false`.
   - [`packages/cli/src/engine.ts`](../../../packages/cli/src/engine.ts#L183) constructs `host_${process.pid}_${++counter}`, which does not match `^req_`.
3. **Host filesystem & config duplication**:
   - [`packages/cli/src/dependencies.ts`](../../../packages/cli/src/dependencies.ts#L1-L200) re-walks repository directories in Node.js instead of receiving normalized workspace/package inventory from Rust.
   - [`packages/cli/src/config.ts`](../../../packages/cli/src/config.ts#L381) (`loadConfig`) spawns a separate child Node process to load configuration.

---

## 6. Regex/Line Patching & Side Analyzer Accuracy

1. **Fragile deletion edits**:
   - [`packages/cli/src/apply.ts`](../../../packages/cli/src/apply.ts#L1-L200) edits source files using line-span slicing, `namedStatements` regexes, and `indexOf("}")` brace scanning instead of verified non-overlapping AST byte `TextEdit` operations.
2. **Low-signal / regex-based side analyzers (`--with`)**:
   - [`crates/shrike-security/src/scan.rs`](../../../crates/shrike-security/src/scan.rs#L1-L200): scans source text with `.find()` without stripping comments/strings and treats arbitrary `"validate"` substring hits as sanitizers.
   - [`packages/mutation/src/index.ts`](../../../packages/mutation/src/index.ts#L1-L200): mutates tokens using regex substitutions that corrupt regex literals, JSX, and TypeScript generics.
   - [`packages/similar/src/index.ts`](../../../packages/similar/src/index.ts#L1-L200): computes regex 3-gram FNV-1a hashes with $O(N^2)$ pairwise comparisons instead of structural AST/MinHash-LSH comparisons.
   - [`crates/shrike-flags/src/scan.rs`](../../../crates/shrike-flags/src/scan.rs#L1-L200) and [`packages/surface/src/index.ts`](../../../packages/surface/src/index.ts#L1-L200): rely on regex/byte scans rather than `oxc_semantic` call sites or GraphSnapshot queries.
   - [`crates/shrike-css/src/scan.rs`](../../../crates/shrike-css/src/scan.rs#L1-L150): maintains a hand-rolled ~1,187-line CSS scanner.

---

## 7. Benchmark & Ground-Truth Blind Spots

- [`benchmarks/generate.mjs`](../../../benchmarks/generate.mjs#L1-L120): the `synthetic-5k` benchmark generator produces simplistic 2-line stub modules that under-exercise scope trees, generics, complex `tsconfig`/`exports` chains, and large multi-symbol files.
- [`fixtures/must-not-report/manifest.json`](../../../fixtures/must-not-report/manifest.json#L1-L60) and fixtures under `fixtures/must-not-report/cases/test-entry-1/`: several test-entry regression fixtures omit `vitest`/`jest` from `package.json`, skewing cross-tool ground-truth parity comparisons when tools consult dependencies to activate test-runner plugins.
