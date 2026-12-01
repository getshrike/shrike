# Phase 5: AST Byte-Exact Deletion Patching & Opt-In Analyzer Rationalization

> **Master Plan:** [MASTER.md](../MASTER.md)  
> **Prerequisites:** [Phase 0](phase-0-verification-and-type-aware.md) (UTF-8 byte / multi-declarator spans) & [Phase 1](phase-1-oxc-semantic-and-single-pass.md) (`oxc_semantic` single-pass AST available)  
> **Research Inputs:** [01-current-codebase-audit.md](../research/01-current-codebase-audit.md#6-regexline-patching--side-analyzer-accuracy), [02-ecosystem-crates-and-tools.md](../research/02-ecosystem-crates-and-tools.md#26-lightningcss-license-tradeoff-shrike-css-phase-5)

---

## 1. Goal

1. Eliminate corrupt source edits inside [`packages/cli/src/apply.ts`](../../../packages/cli/src/apply.ts) by replacing line-span deletion, `namedStatements` regexes, and `indexOf("}")` brace hacks with verified non-overlapping AST byte `TextEdit` generation in Rust and reverse-sorted `Buffer` application in TypeScript.
2. Upgrade or clearly scope Shrike's `--with` opt-in analyzers (`shrike-security`, `packages/mutation`, `packages/similar`, `shrike-flags`, `packages/surface`, `shrike-css`) so they use AST/`oxc_semantic` analysis instead of low-signal regexes without diluting Shrike's core precision reputation.

---

## 2. Exact Scope & Files Touched

| Component | Target Files | Change Summary |
| --- | --- | --- |
| **AST `TextEdit` planner** | `crates/shrike-plan/src/build.rs`, `crates/shrike-plan/src/types.rs`, `crates/shrike-syntax/src/`, [`schemas/deletion-plan.schema.json`](../../../schemas/deletion-plan.schema.json) | Emit minimal non-overlapping UTF-8 byte edits (`edits: [{ startByte, endByte, replacement }]`) per removable item/batch, handling commas, braces, and trivia cleanly. |
| **Byte-exact TS applier** | [`packages/cli/src/apply.ts`](../../../packages/cli/src/apply.ts) | Delete `namedStatements` regex + `indexOf("}")` hacks; splice `Buffer` bytes using Rust-generated `TextEdit` arrays sorted descending and re-parse sanity-check before committing batch. |
| **AST-backed security & flags** | [`crates/shrike-security/src/scan.rs`](../../../crates/shrike-security/src/scan.rs), [`crates/shrike-flags/src/scan.rs`](../../../crates/shrike-flags/src/scan.rs) | Replace raw string `.find()` and `"validate"` substring heuristics with `oxc_ast` / `oxc_semantic` call-expression & literal-safe AST checks (ignoring comments/strings). |
| **AST mutation & fast clones** | [`packages/mutation/src/index.ts`](../../../packages/mutation/src/index.ts), [`packages/similar/src/index.ts`](../../../packages/similar/src/index.ts), [`packages/surface/src/index.ts`](../../../packages/surface/src/index.ts) | Move `mutation` onto TypeScript AST span edits (protecting regex literals, JSX, generics); upgrade `similar` from $O(N^2)$ pairwise regex 3-grams to AST normalization + MinHash/LSH (or delegate to `shrike-clones`); derive `surface` from `GraphSnapshot` / `oxc_semantic`. |
| **CSS scanner decision** | [`crates/shrike-css/src/scan.rs`](../../../crates/shrike-css/src/scan.rs), `deny.toml` (only if `MPL-2.0` explicitly approved) | Explicit gate: either harden `shrike-css` targeted bugs cleanly in pure MIT/Apache Rust, OR get explicit repo approval for `MPL-2.0` in `deny.toml` before considering `lightningcss`. |

---

## 3. Detailed Design

### 3.1 AST-Computed `TextEdit` Deletion Patching

Instead of shipping ambiguous symbol spans to JS and guessing comma/brace removal with `apply.ts` regexes:

1. **Compute Exact Edits in Rust (`shrike-syntax` / `shrike-plan`):**
   - Given the set of dead symbols inside one file scheduled in a batch:
     - **Whole statement declarations** (`export function dead() {}`, single `export const dead = 1;`): remove full declaration span + attached leading doc comment (`/** ... */`) when exclusively attached to that symbol + clean trailing newline.
     - **Partial multi-declarator (`export const live = 1, dead = 2;`):** delete only `dead = 2` plus its separator comma (turning `export const live = 1, dead = 2;` -> `export const live = 1;`, or `export const dead = 1, live = 2;` -> `export const live = 2;`), while deleting the **whole** statement if both `live` and `dead` are removed in the same batch!
     - **Named import/re-export clauses (`import { used, unused } from "./a"`, `export { used, unused } from "./b"`):** remove only the unused specifier + comma; remove the whole `import`/`export` statement only when *all* bindings in that clause become unused and side-effect cleanup applies.
     - **Overlapping edit rejection:** assert non-overlapping strictly ascending `TextEdit { startByte, endByte, replacement }` invariants inside Rust tests and plan builder before serializing [`schemas/deletion-plan.schema.json`](../../../schemas/deletion-plan.schema.json).
2. **Deterministic UTF-8 `Buffer` Application (`packages/cli/src/apply.ts`):**
   - Read file as `Buffer` (preserving exact bytes, avoiding UTF-8/UTF-16 drift!).
   - Validate all edits are in-bounds and non-overlapping, sort descending by `startByte`, slice & concatenate `Buffer` chunks cleanly.
   - Fail closed (roll back edit before verification even starts) if post-edit syntax sanity check detects any parse error introduced by malformed spans.

### 3.2 Rationalizing `--with` Opt-In Analyzers

Rather than leaving regex scanners silently masquerading as deep static analysis:

1. **`shrike-security` (`crates/shrike-security/src/scan.rs`):**
   - Walk `oxc_ast` + `Semantic` instead of substring `.find()` on source text:
     - Comments and non-executing string literals never trigger findings.
     - Replace arbitrary `"validate"` substring suppression with explicit call-graph/parameter flow checks inside the function scope (e.g., recognized sanitizer calls or typed schema parsers).
     - Clearly surface confidence levels so heuristic rules never claim deep inter-procedural taint tracking.
2. **`packages/mutation/src/index.ts`:**
   - Parse target files using `typescript`'s `ts.createSourceFile` (already a core workspace dependency!) and enumerate exact AST binary/unary/conditional/logical operator token spans (`token.getStart(sf)`, `token.getEnd()`). Regex literals (`/a+b/`), JSX closing tags (`</div>`), and TypeScript generics (`Array<T>`) are structurally immune to operator swaps.
3. **`packages/similar/src/index.ts` & `packages/surface/src/index.ts`:**
   - Replace $O(N^2)$ all-pairs cosine matrix on regex 3-grams in `similar` with MinHash + LSH banding over AST-normalized token shingles (keeping worst-case runtime near-linear on 10k functions) — or unify cleanly with Rust `shrike-clones` to remove redundant implementation.
   - Derive API surface changes in `surface` directly from `GraphSnapshot` exported declarations/signatures rather than regex scans.
4. **`shrike-flags` (`crates/shrike-flags/src/scan.rs`):**
   - Query `CallExpression` / `MemberExpression` / JSX prop nodes directly in `oxc_ast` during Phase 1 extraction or dedicated AST pass rather than regex heuristics.
5. **`shrike-css` (`crates/shrike-css/src/scan.rs`):**
   - Maintain strict `deny.toml` compliance by default: audit open bugs in the ~1,187-line CSS scanner cleanly and fix CSS Modules / `@value` / selector scoping gaps in pure MIT/Apache Rust. Only swap to `lightningcss` in a separate RFC PR if maintainers explicitly approve adding `MPL-2.0` to [`deny.toml`](../../../deny.toml).

---

## 4. PR Breakdown (One Concern per PR)

1. **PR 5.1 (`feat(plan,cli):`):** Extend `deletion-plan.schema.json` + `shrike-plan` with byte-exact `TextEdit[]` emission (multi-declarators, comma lists, import/re-export specifiers, JSDoc trivia) and rewrite `packages/cli/src/apply.ts` onto descending `Buffer` splicing + post-edit parse sanity guard.
2. **PR 5.2 (`fix(mutation,similar,surface):`):** Migrate `packages/mutation` to TypeScript AST operator spans, `packages/similar` off $O(N^2)$ pairwise regex hashing onto MinHash/LSH, and `packages/surface` onto `GraphSnapshot` exports.
3. **PR 5.3 (`fix(security,flags,css):`):** Move `shrike-security` and `shrike-flags` onto `oxc_ast` / `Semantic` visits (eliminating comment/string false hits and `"validate"` substring heuristics) and harden `shrike-css` edge cases (preserving `deny.toml` compliance).

---

## 5. Verification Gates

- Deletion patch regression suite covering:
  - Deleting one export from `export const live = 1, dead = 2;` leaves valid formatted code preserving `live`.
  - Deleting one named specifier from multiline imports/re-exports (`import { a, b, } from "./x"`) preserves trailing formatting and compiles cleanly.
  - Multi-byte UTF-8 emojis/CJK in preceding lines do not shift deletion offsets.
- Side-analyzer suites proving:
  - Comments containing SQL/shell keywords do not trigger `shrike-security`; arbitrary variable `const validated = false` does not silence an unsanitized sink.
  - `packages/mutation` never corrupts `/foo != bar/`, JSX tags, or `Map<K, V>` generics.
  - `packages/similar` completes within linear time bounds on 2,000+ functions.
- Required workspace commands:
  ```bash
  cargo build --release -p shrike-engine
  cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
  pnpm -r typecheck && pnpm run lint && pnpm test
  node scripts/check.mjs
  ```
