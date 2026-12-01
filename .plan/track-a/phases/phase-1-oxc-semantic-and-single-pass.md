# Phase 1: Single-Pass Oxc Semantic Extraction & Symbol-Accurate Graph

> **Master Plan:** [MASTER.md](../MASTER.md)  
> **Prerequisites:** Phase 0 recommended first (independent in code, shares `ANALYSIS_VERSION` bump discipline)  
> **Research Inputs:** [01-current-codebase-audit.md](../research/01-current-codebase-audit.md#2-syntax-parsing--semantic-scope-accuracy-shrike-syntax--shrike-graph), [02-ecosystem-crates-and-tools.md](../research/02-ecosystem-crates-and-tools.md#21-oxc_semantic-0900-phase-1)

---

## 1. Goal

Eliminate Shrike's ~20 separate AST walks and un-scoped identifier heuristics by wiring `oxc_semantic` (`0.90.0`) directly into a single-pass `Visit` extractor in `shrike-syntax`, and fix false live retention and attribution bugs in `shrike-graph`:
1. Single parse + `SemanticBuilder::new().with_build_nodes(true).build(&program)` + 1 unified `Visit` pass per file.
2. Lexical scope resolution via `semantic.scoping()` and `root_unresolved_references_ids()` so shadowed locals/params/`catch` bindings never create fake cross-module or member edges.
3. Symbol-granular import edges in `shrike-graph` instead of funneling references through `#__module__`.
4. Fix declaration/class/enum/namespace edge cases and extract script blocks from `.vue`, `.svelte`, `.astro` + support `.d.mts`/`.d.cts`.

---

## 2. Exact Scope & Files Touched

| Crate / File | Planned Change |
| --- | --- |
| [`Cargo.toml`](../../../Cargo.toml), [`crates/shrike-syntax/Cargo.toml`](../../../crates/shrike-syntax/Cargo.toml) | Add `oxc_semantic = "0.90.0"` matching workspace Oxc pin (`deny.toml` MIT clean). |
| [`crates/shrike-syntax/src/parse/mod.rs`](../../../crates/shrike-syntax/src/parse/mod.rs#L251-L300) | Replace ~20 separate AST traversal calls with unified `SemanticBuilder` + single `Visit` extractor. |
| [`crates/shrike-syntax/src/parse/collector.rs`](../../../crates/shrike-syntax/src/parse/collector.rs) | Replace manual scope heuristics in `RefCollector` with `Semantic::scoping()` binding & unresolved-reference queries. |
| [`crates/shrike-syntax/src/parse/declarations.rs`](../../../crates/shrike-syntax/src/parse/declarations.rs) | Deduplicate TS overload signatures onto implementation/canonical group; emit import edge for `export import X = require(...)`. |
| [`crates/shrike-syntax/src/parse/statements.rs`](../../../crates/shrike-syntax/src/parse/statements.rs#L244) | Stop duplicating `VariableDeclaration` references into `module_refs`. |
| [`crates/shrike-syntax/src/parse/classes.rs`](../../../crates/shrike-syntax/src/parse/classes.rs) | Scope `ThisExpression` per enclosing class (`semantic.nodes()`), handle nested classes cleanly, stop misbinding `Box<Foo>` under class `"Box"`, capture `AssignmentPattern` and `readonly` constructor parameter properties. |
| `crates/shrike-syntax/src/` (SFC extractor) | Extract `<script>` / `<script setup>` blocks for `.vue`, `.svelte`, `.astro` with byte-offset shift; recognize `.d.mts` and `.d.cts`. |
| [`crates/shrike-graph/src/builder/imports.rs`](../../../crates/shrike-graph/src/builder/imports.rs#L137) | Attribute imported symbol references directly to target exported symbol keys rather than unconditionally through `#__module__`. |
| [`crates/shrike-graph/src/builder/class_members.rs`](../../../crates/shrike-graph/src/builder/class_members.rs), `enum_members.rs`, `namespace_members.rs` | Consume scoped `Semantic` class/member/namespace references rather than un-scoped global name matches. |
| [`crates/shrike-engine/src/cache.rs`](../../../crates/shrike-engine/src/cache.rs) | Bump `ANALYSIS_VERSION`. |

---

## 3. Detailed Design

### 3.1 Single-Pass `SemanticBuilder` + Fused `Visit` Architecture

Current `parse/mod.rs` invokes ~20 independent helpers/visitors sequentially over `&program`. Replace with a two-step parse pipeline inside [`crates/shrike-syntax/src/parse/mod.rs`](../../../crates/shrike-syntax/src/parse/mod.rs):

1. **Parse + Oxc Semantic Build:**
   ```rust
   let parse_ret = Parser::new(&allocator, source, source_type).parse();
   let semantic_ret = SemanticBuilder::new()
       .with_build_nodes(true)
       .build(&parse_ret.program);
   let semantic = &semantic_ret.semantic;
   let scoping = semantic.scoping();
   ```
   *(Deterministic note: always iterate symbol IDs, scope IDs, or AST nodes in pre-order AST/span order and store extracted outputs in `BTreeMap`/`BTreeSet` — never rely on `HashMap` iteration inside `scoping`!)*

2. **Fused Single-Pass `Visit` Extractor (`FusedExtractor<'a, 's>`):**
   - Maintain a lightweight stack of active graph owners during the single AST walk (`SymbolOwnerStack`: top-level declaration / class / namespace / module top-level).
   - On entering a declaration (`Function`, `VariableDeclarator`, `Class`, `TSEnumDeclaration`, `TSInterfaceDeclaration`, `TSTypeAliasDeclaration`, `TSModuleDeclaration`): push owner symbol context.
   - On visiting any identifier reference (`IdentifierReference`, member expression, JSX element/member, type reference `TSTypeReference`):
     - Query `scoping` (`symbol_id` from reference) directly:
       - If the reference resolves to an `import` binding in module scope -> record direct `ImportedRef { local_symbol_id, source, imported_name }` attributable to the *enclosing owner symbol* (NOT `module_refs` unless actually inside top-level side-effect statement!).
       - If it resolves to a local declaration shadowed inside an inner block/function/catch -> credit that local scope only, **not** an identically named module import or class/enum alias!
       - If it appears in `root_unresolved_references_ids()` -> record only when relevant for implicit globals or side-effect heuristics, without hallucinating local variable hits.
   - **Fix `statements.rs:244` duplication:** top-level `VariableDeclaration` initializers add edges ONLY from that variable symbol's `references` list; top-level pure expression calls (e.g. `registerPlugin()`) stay on `module_refs`.

### 3.2 Targeted Accuracy Fixes in Declarations, Classes & SFCs

1. **Overload signature deduplication (`declarations.rs`):**
   - Group contiguous `Function` overload signatures (`function foo(x: string): void;` followed by implementation `function foo(x: unknown) {}`) under one canonical declaration record per file + name + implementation span (preserving ambient overload signatures in `.d.ts` / `.d.mts` / `.d.cts` when no body follows).
   - Handle TypeScript `export import X = require("./mod");` by registering both the CJS `require("./mod")` module/symbol import edge AND exporting symbol `X`.
2. **Scoped `this` and parameter property precision (`classes.rs`):**
   - Track a stack of `EnclosingClass` descriptors mapped from `oxc_semantic` class `ScopeId`s:
     - `this.x` credits the **innermost** enclosing class/method receiver (`ClassContext`), NOT an outer enclosing class when inside a nested class expression or non-bound `function()` callback (non-arrow `function` rebinds `this`, marking dynamic/escaped unless class method/arrow).
     - Distinguish type arguments in `extends Box<Foo>` / `implements Iface<Bar>`: collect `"Box"`/`"Iface"` type references without registering generic parameter `Box` as a runtime class alias target for `"Box"`.
     - Parse constructor parameters wrapped in `AssignmentPattern` (`constructor(public x = 1)`) and `readonly` modifiers (`constructor(readonly id: string)`).
3. **SFC Script Extraction (`.vue`, `.svelte`, `.astro`) & `.d.mts`/`.d.cts`:**
   - Add a deterministic, zero-new-dependency script tag scanner for `.vue`, `.svelte`, and `.astro` (`<script ...>` blocks including `lang="ts"` / `lang="tsx"`, tracking `<script setup>` exports/defines like `defineProps`, `defineEmits`, `defineExpose` and module scripts).
   - Parse each extracted `<script>` slice with Oxc `SourceType` matching its `lang` attribute, then add the `<script>` content's start byte offset cleanly to every returned `Span` so diagnostics and graph symbols point to exact real source file offsets!
   - Treat `.d.mts` and `.d.cts` identically to `.d.ts` in `module_kind` classification.

### 3.3 Symbol-Granular Import Edges in `shrike-graph`

Fix [`crates/shrike-graph/src/builder/imports.rs`](../../../crates/shrike-graph/src/builder/imports.rs#L137) and [line 169](../../../crates/shrike-graph/src/builder/imports.rs#L169):
- **Before:** importing module `A` attaches import dependency edges from `B#__module__` -> `A#sym` (or keeps `B`'s imports anchored on `B#__module__`), so if `B#liveExport` is reachable, `B#__module__` keeps `B`'s unused import `unusedHelper` from `A` reachable!
- **After:**
  - Named / default / namespace member imports (`import { used, unused } from "./a"`): attribute edge `B#consumerSymbol -> A#used` ONLY if `used` is referenced inside `B#consumerSymbol`!
  - Dead imports inside `B` (never referenced by any symbol in `B` or only referenced by dead symbols inside `B`) do **not** attach edges from `B#__module__` to `A#unused` (unless `B` or `A` is explicitly marked side-effectful / bare `import "./a"`).
  - Verify compatibility with barrel pruning tests and `fixtures/must-not-report/` (barrel files with `sideEffects: false` / clean ESM modules).

---

## 4. PR Breakdown (One Concern per PR)

1. **PR 1.1 (`feat(syntax):`):** Wire `oxc_semantic = "0.90.0"` into `shrike-syntax`; unify AST extraction into single-pass `FusedExtractor` with `SemanticBuilder`, fix shadowing (`RefCollector`), `statements.rs:244` duplication, overloads, `export import = require()`, and `classes.rs` fixes.
2. **PR 1.2 (`feat(syntax):`):** Add `.vue`/`.svelte`/`.astro` `<script>` extraction with byte-offset remapping and `.d.mts`/`.d.cts` support.
3. **PR 1.3 (`fix(graph):`):** Decouple import edges from `#__module__` onto referencing consumer symbols in `imports.rs`, update `class_members.rs` / `enum_members.rs` / `namespace_members.rs` for scoped refs, bump `ANALYSIS_VERSION`, and validate fixtures + determinism.

---

## 5. Verification Gates

- Unit & regression fixtures in `crates/shrike-syntax` and `crates/shrike-graph`:
  - Shadowed parameter/local variable with same name as an imported export does NOT mark that import reachable.
  - Partially live module with an unused named import (`import { deadHelper } from "./helpers"`) reports `deadHelper` dead (when side-effect-free).
  - Nested class `this.innerMethod()` credits inner class, not outer class.
  - `.vue` `<script setup lang="ts">` and `.svelte` `<script lang="ts">` imports resolve with accurate source byte spans.
  - Single-pass benchmark confirms reduced per-file parse+extract latency on `shrike-syntax`.
- Required workspace commands:
  ```bash
  cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
  cargo deny check
  cargo build --release -p shrike-engine
  pnpm test && node scripts/check.mjs
  ```
