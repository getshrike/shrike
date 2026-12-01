# Phase 2: Replace Custom Resolver with `oxc_resolver` & Monorepo Accuracy

> **Master Plan:** [MASTER.md](../MASTER.md)  
> **Prerequisites:** Can execute cleanly after Phase 0; independent of Phase 1 (both converge on accurate graph construction before Phase 3/4)  
> **Research Inputs:** [01-current-codebase-audit.md](../research/01-current-codebase-audit.md#3-custom-module-resolution-gaps-shrike-resolve), [02-ecosystem-crates-and-tools.md](../research/02-ecosystem-crates-and-tools.md#22-oxc_resolver-phase-2)

---

## 1. Goal

Replace Shrike's custom ~1,200-line module resolver in `crates/shrike-resolve/` (`config.rs`, `resolver.rs`, `util.rs`) with `oxc_resolver` wrapped in a deterministic workspace facade, solving real-world monorepo and modern ESM resolution bugs:
1. Support per-package `tsconfig.json` discovery, `"extends"` chains, project `"references"`, `"rootDirs"`, `"baseUrl"`, `"paths"`, and JSONC parsing without string corruption (`strip_json_comments` removal).
2. Remove hardcoded `@/` and `~/` -> `<root>/src/` hacks in favor of true config-driven alias/path lookup.
3. Support `package.json` subpath `"imports"` (`#internal`), wildcard `"exports"` patterns, nested conditional `"exports"` (`import` -> `types`/`default`), and modern TS extensions (`.mts`, `.cts`, `.jsx` -> `.tsx`, `.cjs` -> `.cts`).
4. Preserve deterministic `resolverHash`, cross-platform forward-slash path canonicalization, and zero `HashMap` ordering leaks.

---

## 2. Exact Scope & Files Touched

| File | Planned Change |
| --- | --- |
| [`Cargo.toml`](../../../Cargo.toml), [`crates/shrike-resolve/Cargo.toml`](../../../crates/shrike-resolve/Cargo.toml) | Add `oxc_resolver` (e.g. `11.24.x`, MIT); align workspace `rust-version` with `oxc_resolver` MSRV and CI (`1.100`) after running `cargo deny check`. |
| [`crates/shrike-resolve/src/config.rs`](../../../crates/shrike-resolve/src/config.rs) | Delete hand-rolled JSONC comment stripper & single-root tsconfig/package alias loader; retain only normalized Shrike config types, deterministic `resolver_hash` calculation, and workspace package discovery. |
| [`crates/shrike-resolve/src/resolver.rs`](../../../crates/shrike-resolve/src/resolver.rs) | Replace manual filesystem probing and subpath heuristics with `oxc_resolver::Resolver` (`TsconfigDiscovery::Auto` / `Manual`), thread-safe caching, and workspace-boundary classification. |
| [`crates/shrike-resolve/src/util.rs`](../../../crates/shrike-resolve/src/util.rs) | Delete unused/duplicate helper file cleanly. |
| `crates/shrike-resolve/src/path.rs`, `crates/shrike-resolve/src/lib.rs` | Keep `#![forbid(unsafe_code)]`; normalize Windows `\` paths and relative package classification deterministically. |
| `crates/shrike-graph/src/discovery.rs`, `crates/shrike-engine/src/cache.rs` | Verify monorepo workspace package boundaries match `shrike-resolve` package classification; bump `ANALYSIS_VERSION`. |

---

## 3. Detailed Design

### 3.1 Wrapping `oxc_resolver::Resolver` Deterministically

1. **Public Shrike Interface Preserved (`Resolver` struct in `crates/shrike-resolve/src/resolver.rs`):**
   Keep downstream crate API boundaries clean (`shrike-graph`, `shrike-engine`) while upgrading internal behavior:
   - `Resolver::new(root: &Path, files: &[String], config: &EngineConfig) -> Self`
   - `Resolver::resolve(&self, importer: &str, specifier: &str) -> ResolvedSpecifier`
   - `Resolver::package_for(&self, file: &str) -> Option<&PackageInfo>`
   - `Resolver::resolver_hash(&self) -> &str`
2. **`ResolveOptions` Configuration:**
   - **TypeScript configs (`tsconfig`):**
     - Default to `Some(TsconfigDiscovery::Auto)` so each importer file automatically picks up its nearest `tsconfig.json`, resolves `"extends"` chains cleanly, honors `"rootDirs"` and `"paths"`, and follows TypeScript project `"references"` (`TsconfigReferences::Auto`).
     - When `EngineConfig` explicitly specifies a custom `tsconfig` path, supply `TsconfigDiscovery::Manual(TsconfigOptions { config_file, references: TsconfigReferences::Auto })`.
   - **Extension & ESM mapping:**
     - `extensions`: `[".ts", ".tsx", ".mts", ".cts", ".d.ts", ".d.mts", ".d.cts", ".js", ".jsx", ".mjs", ".cjs", ".json"]`
     - `extension_alias`:
       - `".js"` -> `[".ts", ".tsx", ".d.ts", ".js"]`
       - `".jsx"` -> `[".tsx", ".d.ts", ".jsx"]`
       - `".mjs"` -> `[".mts", ".d.mts", ".mjs"]`
       - `".cjs"` -> `[".cts", ".d.cts", ".cjs"]`
     - `condition_names`: configurable per runtime preset (`"types"`, `"import"`, `"require"`, `"node"`, `"default"`, plus framework conditions like `"development"` / `"react-server"` / `"browser"` only when configured).
   - **Subpath `"imports"` & `"exports"`:** handled natively by `oxc_resolver` (`imports_fields: vec![vec!["imports".into()]]`, `exports_fields: vec![vec!["exports".into()]]`), including nested condition objects and wildcard `*` targets.
3. **Host-Free Normalization & Determinism:**
   - Never expose canonicalized OS host paths (`C:\repo\...`, `/home/runner/...`) into snapshot JSON or diagnostics: strip normalized `root` prefix and convert `/` separators consistently across Linux, macOS, and Windows.
   - Compute `resolver_hash` deterministically (BLAKE3 over sorted normalized `EngineConfig` resolve options + sorted discovered `tsconfig*.json` contents + sorted workspace `package.json` `exports`/`imports`/`main`/`module`/`types`/`dependencies` manifests).
   - Classify resolutions cleanly:
     - Path inside repo & outside `node_modules` -> `ResolvedSpecifier::Internal(relative_path)`
     - Path inside `node_modules` OR external package without local workspace source -> `ResolvedSpecifier::External { package, specifier }` (checking `workspace_packages` first so workspace symlinks inside `node_modules/@scope/pkg` still map to local workspace source files!).
   - **Phase 3 Git ODB hook preparation:** design a clean `FileSystem` abstraction (via `oxc_resolver::FileSystem` trait if resolving in-memory/Git blobs in Phase 3) so Phase 3 can swap OS disk lookups for historical `gix-odb` blob/tree lookups without re-writing resolver logic!

---

## 4. MSRV & `cargo-deny` Gate

Before locking exact `oxc_resolver` version in `Cargo.toml`:
1. Inspect `Cargo.toml` (`rust-version = "1.85"`) vs CI toolchain (`1.100.0`). Bump `rust-version` intentionally (documenting in `CHANGELOG` / PR summary) OR pick the newest `oxc_resolver` release compatible with desired MSRV.
2. Run `cargo deny check` specifically to inspect every transitive crate pulled by `oxc_resolver` (`simdjson` / `pnp` / OS crates if any) against [`deny.toml`](../../../deny.toml). Disable optional PNP/non-needed cargo features if any optional feature introduces unwanted transitive crates.

---

## 5. PR Breakdown (One Concern per PR)

1. **PR 2.1 (`build(resolve):`):** Verify `oxc_resolver` + `rust-version` + `cargo deny check` cleanly in `Cargo.toml` / `crates/shrike-resolve/Cargo.toml` and remove dead `src/util.rs`.
2. **PR 2.2 (`feat(resolve):`):** Swap `shrike-resolve` internals to `oxc_resolver::Resolver`, implementing deterministic relative-path normalization, workspace symlink-to-source mapping, extension aliases (`.mts`/`.cts`/`.jsx->.tsx`), and canonical `resolver_hash`.
3. **PR 2.3 (`test(resolve):`):** Add comprehensive monorepo integration tests (`tsconfig` `extends` + project `references`, per-package `@/*` aliases without `<root>/src` hardcoding, wildcard & nested conditional `package.json` `exports`, subpath `#imports`, JSONC `"a,}"` strings, Windows separator determinism) and bump `ANALYSIS_VERSION`.

---

## 6. Verification Gates

- Unit & monorepo fixture tests covering all 8 resolved failure classes from [Research 01](../research/01-current-codebase-audit.md#3-custom-module-resolution-gaps-shrike-resolve).
- Differential check against TypeScript / bundler expectations + cross-platform CI (`macos`, `windows`, `linux`) determinism verification (`schemas/graph-snapshot.schema.json` unchanged).
- Required workspace commands:
  ```bash
  cargo deny check
  cargo fmt --all -- --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
  cargo build --release -p shrike-engine
  pnpm test && node scripts/check.mjs
  ```
