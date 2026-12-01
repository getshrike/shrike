# Phase 0: Fail-Closed Verification, Real Type-Aware Semantics & Span Integrity

> **Master Plan:** [MASTER.md](../MASTER.md)  
> **Prerequisites:** None (ships first to eliminate false `"verified"` deletion receipts before speeding up the graph)  
> **Research Inputs:** [01-current-codebase-audit.md](../research/01-current-codebase-audit.md#1-fail-open-verification--type-aware-gaps-highest-priority-trust-risks), [02-ecosystem-crates-and-tools.md](../research/02-ecosystem-crates-and-tools.md#3-typescript-56--typescript-7-tsgo--tsc---lsp-architecture-phase-0)

---

## 1. Goal

Make Shrike's core differentiator—safe, Guard-and-Go deletion verification—strictly fail-closed and semantically accurate:
1. Ensure isolated verification worktrees can actually resolve dependencies (`node_modules`) before running checks.
2. Never record deletion receipts as `"verified"` when checks were skipped (`null`) or masked by `known-failure` baseline matching.
3. Replace `@shrike/type-aware`'s global `node.text === name` string walk with genuine TypeScript semantic reference resolution (`ts.createLanguageService()` on TS 5/6 and JSON-RPC `tsc --lsp --stdio` for TypeScript 7+).
4. Fix UTF-8 byte vs UTF-16 JS string slicing corruption in host commands and separate multi-declarator spans in the Rust graph builder.

---

## 2. Exact Scope & Files Touched

| Component | Target Files | Change Summary |
| --- | --- | --- |
| **Worktree env setup** | [`packages/cli/src/git.ts`](../../../packages/cli/src/git.ts#L127), `packages/verifier/src/run/environment.ts` | Populate/link workspace `node_modules` safely inside `createBranchWorktree` or mark worktree environment unready rather than running blind checks. |
| **Fail-closed verifier** | [`packages/verifier/src/test-impact.ts`](../../../packages/verifier/src/test-impact.ts#L142), [`packages/verifier/src/classify.ts`](../../../packages/verifier/src/classify.ts#L52), `packages/verifier/src/baseline.ts`, [`packages/cli/src/commands/prune.ts`](../../../packages/cli/src/commands/prune.ts#L434) | Separate `"skipped"` / `"known-failure"` / `"baseline-failed"` outcomes from `"verified"`; block auto-commit unless verified (or explicit user bypass flag). |
| **Receipt schema parity** | `schemas/receipt.schema.json`, `schemas/receipt-summary.schema.json`, `packages/receipts/src/` | Inspect and update receipt verification outcome statuses and schema validation in lockstep with verifier outcomes. |
| **Type-aware semantic oracle** | [`packages/type-aware/src/index.ts`](../../../packages/type-aware/src/index.ts#L141-L208), `packages/cli/src/commands/type-aware.ts`, `packages/type-aware/src/` (new adapters) | Implement async `SemanticOracle` with `TsLanguageServiceBackend` (`findReferences` + `TypeChecker`) and `TsNativeLspBackend` (`tsc --lsp --stdio`). |
| **UTF-8 / UTF-16 spans** | [`packages/cli/src/commands/flags.ts`](../../../packages/cli/src/commands/flags.ts#L88-L93), [`packages/cli/src/commands/branches.ts`](../../../packages/cli/src/commands/branches.ts#L60-L68), shared TS offset util | Convert UTF-8 byte spans from Rust (`Span.start`, `Span.end`) into UTF-16 code unit indices via `Buffer` byte-to-char mapping before slicing JS strings. |
| **Multi-declarator spans** | [`crates/shrike-graph/src/builder/files.rs`](../../../crates/shrike-graph/src/builder/files.rs#L1856), `crates/shrike-syntax/src/`, [`crates/shrike-engine/src/cache.rs`](../../../crates/shrike-engine/src/cache.rs) | Emit per-declarator declaration span distinct from statement span on `export const a = 1, b = 2`; bump `ANALYSIS_VERSION`. |

---

## 3. Detailed Design

### 3.1 Fail-Closed Worktree Verification

1. **Worktree `node_modules` linking (`packages/cli/src/git.ts`, `packages/verifier/src/run/environment.ts`):**
   - Before invoking baseline or post-batch verification inside a temporary worktree, inspect root and workspace `node_modules` directories.
   - If the main repo has `node_modules` (and workspace-package `node_modules`), create symlink/junction mirrors inside the worktree pointing back cleanly (only if no tracked files exist at those paths), OR verify tool resolution (`typecheckCmd` / `testCmd` preflight).
   - Add an explicit worktree readiness check: if `node_modules` is required by detected `package.json` scripts and missing, fail baseline preparation immediately instead of letting test runners fail with missing modules that later downgrade into `known-failure`.
2. **Distinguish `"skipped"` and `"known-failure"` from `"verified"` (`test-impact.ts`, `classify.ts`, `prune.ts`):**
   - Replace nullable `selectedTestCheck()` return behavior with an explicit discriminated result: `{ status: "ran", check } | { status: "not-applicable", reason } | { status: "unavailable", reason }`.
   - In `classify.ts`, never promote `known-failure` (failing both before and after) into `"verified"` when deciding whether a deletion batch passed gates. Update `prune.ts` ([lines 434 & 454](../../../packages/cli/src/commands/prune.ts#L434-L454)) to enforce:
     - All configured mandatory checks ran with exit status 0 -> outcome `"verified"`.
     - Baseline red (`known-failure`) or tests unrunnable -> block commit and roll back unless the caller explicitly passed an explicit unsafe override (and record the exact downgraded outcome in the receipt).
   - Check `schemas/receipt.schema.json` and `schemas/receipt-summary.schema.json` with `node scripts/check.mjs` so receipt status enums match schema contracts cleanly.

### 3.2 Real TypeScript Semantic Oracle (`@shrike/type-aware`)

Replace global `node.text === name` scanning in [`packages/type-aware/src/index.ts`](../../../packages/type-aware/src/index.ts#L141-L208) with an async `SemanticOracle` abstraction:

```ts
export interface SemanticOracle {
  findExternalReferences(query: SymbolQuery): Promise<ReferenceLocation[]>;
  isMemberStructurallyRequired(query: MemberQuery): Promise<boolean>;
  dispose(): Promise<void>;
}
```

1. **UTF-8 Byte <-> UTF-16 Offset Bridge:**
   - Rust emits UTF-8 byte offsets `[start, end)`. TypeScript `LanguageService` and LSP operate on UTF-16 offsets / `(line, character)` coordinates.
   - Build a single verified helper (`utf8ByteOffsetToUtf16(sourceText, byteOffset)` and `utf8ByteOffsetToLineCol(sourceText, byteOffset)`) in a shared host package utility and reuse it across `@shrike/type-aware`, `flags.ts`, and `branches.ts`.
   - Add multi-byte UTF-8 regression tests (leading emoji / CJK / accented comments before declarations) in TypeScript unit tests.
2. **Backend A — TypeScript 5/6 In-Process `LanguageService` (`typescript: ^5.9.3`):**
   - Instantiate ONE `ts.createLanguageService(host)` per command/query batch rather than rebuilding programs repeatedly.
   - Locate the AST node at the declaration's UTF-16 position (`getTouchingPropertyName` / token walk), verify symbol binding via `program.getTypeChecker().getSymbolAtLocation(node)`.
   - Call `languageService.findReferences(fileName, declarationStartPos)`:
     - Exclude self-declaration hits and hits inside symbols scheduled for simultaneous batch deletion.
     - Inspect remaining `ReferenceEntry` sites across project files cleanly (accurately distinguishes shadowed locals, distinct same-named properties on unrelated types, renamed re-exports, and JSX component tags).
   - Call `languageService.getImplementationAtPosition(fileName, pos)` for class methods / interface implementations so structurally dispatched methods are never falsely treated as unreferenced.
3. **Backend B — TypeScript 7 Native LSP (`tsc --lsp --stdio`):**
   - Detect native `tsgo` / TS 7 `tsc` binary cleanly when configured or when `tsc --version` indicates TS 7 without JS `createLanguageService` parity.
   - Spawn `tsc --lsp --stdio` once per query session using lightweight JSON-RPC framing (`initialize`, `initialized`, `textDocument/references`, `textDocument/implementation`, `shutdown`).
   - Normalize returned `Location[]` URIs back to relative forward-slash repo paths and compare against Shrike deletion candidates identically to Backend A.

### 3.3 Separate Declarator Spans for Multi-Declarators

- In [`crates/shrike-syntax`](../../../crates/shrike-syntax) and [`crates/shrike-graph/src/builder/files.rs`](../../../crates/shrike-graph/src/builder/files.rs#L1856), separate:
  - `declarator_span`: exact `VariableDeclarator` span (`a = 1`), vs
  - `statement_span` / removal span (including surrounding declaration when only 1 declarator exists, vs declarator + comma when deleting one member of `export const a = 1, b = 2`).
- Bump `ANALYSIS_VERSION` in [`crates/shrike-engine/src/cache.rs`](../../../crates/shrike-engine/src/cache.rs) so cached summaries never mix old and new declarator spans.

---

## 4. PR Breakdown (One Concern per PR)

1. **PR 0.1 (`fix(verifier):`):** Fix `createBranchWorktree` `node_modules` availability + fail-closed test/baseline classification in `test-impact.ts`, `classify.ts`, `prune.ts`, and receipt schemas.
2. **PR 0.2 (`fix(cli):`):** Extract UTF-8 byte-to-UTF-16 index conversion helper; fix `flags.ts` and `branches.ts` source slicing with non-ASCII tests.
3. **PR 0.3 (`feat(type-aware):`):** Replace `node.text === name` walk with `SemanticOracle` (`TsLanguageServiceBackend` + `TsNativeLspBackend` behind feature detection) and real `findReferences` / `TypeChecker` verification tests.
4. **PR 0.4 (`fix(syntax,graph):`):** Separate multi-declarator declaration vs statement spans in `shrike-syntax` / `shrike-graph` and bump `ANALYSIS_VERSION`.

---

## 5. Verification Gates

- TypeScript unit & e2e tests proving:
  - A `prune` run inside a worktree where baseline has a failing test or missing test runner **refuses** to stamp outcome `"verified"`.
  - A same-named unrelated identifier `foo` in module `b.ts` does **not** falsely block verified removal of dead `export function foo()` in `a.ts` under `@shrike/type-aware`.
  - Structurally invoked interface method or JSX component referenced via renamed import IS caught by `@shrike/type-aware`.
  - Multi-byte UTF-8 prefixes in `flags` and `branches` produce exact character slices without truncation/panics.
- Required workspace commands:
  ```bash
  cargo build --release -p shrike-engine
  cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
  pnpm -r typecheck && pnpm run lint && pnpm test
  node scripts/check.mjs
  ```
