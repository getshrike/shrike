# Improving deadness accuracy: PhilFacilities evidence

Companion to [dead-file-findings.md](dead-file-findings.md), which records what
looked dead in a polyglot Python + Next.js repo. A companion field report from
the Requo repo (`SHRIKE-ACCURACY-IMPROVEMENTS.md` at the repository root)
covers string-referenced assets, re-export-alias reasons, library-surface
directories, diagnostics gating, and manual scripts from a large TS app; this
doc adds the classes that evidence does not reach, plus a read-only audit of
the current engine against each class. Verdicts cite code or fixtures; two
findings are code-read inferences flagged below as unverified.

## Verdict summary

| Trap class | Verdict | Key evidence |
| --- | --- | --- |
| Framework-injected entries | PARTIAL | Enumerated frameworks are thorough (`builder/entries/detect.rs`); generic decorator conventions are not discovered |
| Alias / extension / barrel resolution | HANDLED | `crates/shrike-resolve/src/resolver.rs` (`EXTENSION_ALIAS`, tsconfig paths, `@/` fallback); one lexical-fallback gap |
| Whole-file vs export granularity | HANDLED | Symbol-level spans, alias symbols, strict unused-file rule (`builder/files.rs`, `types.rs`) |
| Test-only-used production code | PARTIAL | Safe default (tests are entries); no `testOnly` surface in output |
| Defined-ahead / public vocabulary | PARTIAL | Package-entry + glob protection exists; no intent marker, no drift notion |
| Dynamic / string references | PARTIAL | Scoped unknowns for `eval`/dynamic import; no path-string or cross-language pass |
| Generated / oversized files | PARTIAL | Header + glob detection; no size guard; one inverted filter (unverified) |
| Confidence / witness model | PARTIAL | Strong proof model; two vocabularies coexist; blocked list appears unemittable (unverified) |
| Platform / env-gated reachability | PARTIAL | Metro variants handled; runtime labels recorded but not used as filters |
| Polyglot repos | MISSING (by design, unlabeled) | TS/JS-only discovery; metric is a TS-subset percentage with no disclosure |

## 1. Test-only-used production code needs its own surface

PhilFacilities evidence: an entire async acquirer class (109 lines), plus
`fetch_many`, a native-batch property, a superseded boundary loader, and a
superseded report builder were referenced only by tests. Production
reachability was zero for all five; test reachability was the only thing
keeping them "live", and the tests were protecting the dead code's existence
rather than user behavior.

Shrike's default is safe (`EntryPolicy::Local`, `test_entries: true` in
`crates/shrike-core/src/config.rs`), and a production policy exists in config
— but the output never distinguishes the two views. The non-test BFS already
exists inside the opt-in dead-tests cascade
(`crates/shrike-engine/src/cleanup.rs`, `production_live`), yet no `testOnly`
field reaches symbols or candidates; test-only liveness is inferable only
manually from a witness path's first entry.

Suggestion: compute the non-test BFS alongside `internal_only` in
`builder/analysis.rs` and expose a `testOnlyExports` advisory list (same
posture as `internal_only`), plus a `test-only` reason when delta/cascade
proposes such a symbol. Size S–M; the logic exists.

## 2. Defined-ahead vocabulary: add a membership/drift notion

PhilFacilities evidence: seven aggregate constants in the canonical taxonomy
module had zero importers, yet they were the single source of truth for
controlled vocabularies — including a 49-value `FUNCTION_CODES` tuple whose
strings adapters emit as literals. Reachability alone cannot distinguish
*abandoned* from *canonical-ahead-of-use*. A membership test (every adapter
literal ∈ taxonomy set) separated them immediately and found real drift:
three codes taxonomy lacked and one adapter variant to align. After wiring,
the drift set is pinned empty.

Shrike has the protection half (package `exports` → `public_sources`, config
globs, `.d.ts` in `builder/files.rs`) but no intent signal beyond that: no
`private:` awareness in the entry guess, no `@public`-style marker, and
`CleanupKind::PublicApiReduction` is defined but never constructed. A design
system without a root barrel, or a vocabulary consumed only from another
language or docs, presents as dead.

Suggestions:

- Emit a blocked-with-reason list naming the protection (package entry /
  `.d.ts` / glob) so "kept deliberately" is auditable — see §5 for why this
  list may currently be empty by construction.
- Support a JSDoc `@public` marker in entry detection for
  defined-ahead surface.
- Fixture: a `must-not-report` case for a defined-ahead constant collection
  with literal consumers elsewhere, mirroring the membership-test pattern.

## 3. Path/URL string references are the dominant polyglot false positive

PhilFacilities evidence: SQL-builder helpers used only by migration files, a
reporting helper named only from a shell script, and search-view builders
referenced only by view-recreation migrations all read as dead to an
import-graph scan. The Requo report (§1) shows the TS form of the same class:
`public/sw.js` flagged unused despite `serviceWorker.register("/sw.js")`.

Audit verdict: Shrike handles dynamic *specifiers* conservatively (scoped
unknowns for `eval`, `require(var)`, template prefixes in
`builder/imports.rs`), and follows package scripts, workflow `run:` scalars,
and `child_process` literals — but served-asset URL strings are deliberately
no-edge (`builder/imports.rs:40-45`), non-TS launchers naming TS paths
(`.py`/`.sh`/`Makefile`) are unfollowed, and symbol-name strings are never
searched. The opt-in assets surface does not suppress core candidates.

Suggestion (aligns with Requo §1): a default path-string reference pass —
scan TS string literals, workflows, package scripts, and `.py`/`.sh`/`.yml`/
`Makefile` text for repo-relative paths and `/<basename>` URLs matching
non-imported files; emit probable edges or blocked reasons. This is the
ranked #1 improvement in both field reports.

## 4. Generated and oversized files need a hard guard

PhilFacilities evidence: `knip` crashed the whole scan (oxc parser array-buffer
allocation failure) on a repo containing an 8,133-line generated OpenAPI
schema. A tool that dies on generated input reports nothing.

Audit verdict: Shrike detects `@generated` headers (first 4,096 chars),
path globs, and output directories, parses generated files for edges but
never as candidates, and protects parse failures. Gaps: no per-file
size/symbol guard anywhere in discovery (`read_to_string` whole-file at
`crates/shrike-engine/src/analyze.rs:226`); an *unmarked* 8k-line generated
client is fully parsed, counted in the denominator, and its exports
reported; headers after a >4KB license banner are missed. One code-read
inference, unverified by execution: the `includeGenerated` filter at
`builder/mod.rs:381` looks redundant/inverted given the unconditional
exclusion at `:380` — worth a confirming test before citing it as a bug.

Suggestion: widen the header scan (leading comment block / 64KB head), add
`maxFileBytes` → `Skipped` + `oversized_file` diagnostic (protected, excluded
from the metric), and add an oversized-unmarked-generated fixture to
`fixtures/dead-files/` (currently `basic` only).

## 5. One confidence vocabulary, and actually emit the blocked list

PhilFacilities evidence: `vulture`'s confidence ranking was anti-correlated
with deletability (real dead code sat at 60% because tests referenced it;
framework code sat at 60% because frameworks call it). Shrike's derived
`proven|strong|probable|blocked` model is the right shape — but two
vocabularies coexist: legacy report items use `certain|probable|unknown` with
`certain` hardcoded for never-used symbols
(`packages/cli/src/report/build.ts:509`), and "proven" currently means "no
witness in the modeled graph", which overclaims exactly where string
references (§3) are unmodeled. Second code-read inference, unverified:
`shrike-plan` builds blocked records from proofs with reason "public API/
generated", but proof retention keeps only candidate proofs while public/
generated symbols are excluded from candidates — that blocked source appears
empty by construction, and no test covers it.

Suggestions: retain/emit blocked records in the snapshot; use one confidence
vocabulary everywhere; downgrade `certain` when the file/package has unknowns
or unanalyzed reference surfaces. Fixture: a `must-not-report` case asserting
a public-API symbol appears in blocked-with-reason, not merely absent.

## 6. Honor `entryAdapters` and abstain on decorated exports

PhilFacilities evidence (Python form): framework-injected entry points —
route handlers, event listeners, stdlib parser hooks — produced ~200 false
"unused" candidates in name-based scans. The TS forms are decorator-based
frameworks (NestJS, Angular) and plugin conventions.

Audit verdict: enumerated frameworks are handled with unusual depth
(filesystem routing gated on the owning package's dependencies, per-stem
scoped export lists, 326 two-sided `must-not-report` cases). But the
extensibility point is stubbed and unwired: `entryAdapters` exists in config
schema and `crates/shrike-core` with no consumer in `crates/`, and plugin
entry globs are validated by the CLI but never consumed. A decorated exported
class is "opaque" for member diagnostics, yet the symbol itself gets no
entry or abstention.

Suggestion: wire `entryAdapters` + plugin globs into scan entry detection,
and emit unreferenced decorated exports as blocked-with-reason rather than
proven candidates. Decorated flags already exist in parse summaries.

## 7. Resolver completeness: one extension table, Vite aliases

PhilFacilities evidence: a naive TS import-graph scan flagged 60 of 104
files dead purely from `@/` alias and extension-resolution misses; the
corrected scan found zero. Alias resolution is where naive tools die.

Audit verdict: Shrike's resolver is the strong counterpoint — tsconfig
`paths` with longest-prefix wins, `@/`/`~/` fallback to `src/`, `.js→.ts`
extension aliasing. Two small gaps: the lexical fallback probing covers
`.js→.ts`/`.mjs→.mts` but not `.jsx→.tsx`/`.cjs→.cts` (only the oxc path
covers all four), and there is no `vite.config` `resolve.alias` parser where
webpack/next equivalents exist.

Suggestion: one shared extension-alias table for both probing paths; parse
Vite alias config like webpack's. Size S.

## 8. Label the metric's language scope

PhilFacilities evidence: the repo is ~570 Python files plus 104 TS files.
Any TS-only scan's "dead weight %" describes the TS subset; presented
repo-wide it misleads prioritization by an order of magnitude.

Audit verdict: multi-language analysis is an explicit non-goal, discovery
includes only TS/JS-family files, and the denominator sums eligible snapshot
files only — with no unanalyzed-language disclosure. Cross-language
references (§3) are likewise invisible in both directions.

Suggestion: report `unanalyzedFilesByExtension` in scan/report summaries
(discovery already walks the tree; counting skipped extensions is cheap) and
label the metric as TS/JS dead weight. Size S for labeling.

## What already works (keep)

- **Symbol-attributed, barrel-aware reachability with PR delta.** Dead
  re-export aliases are first-class even when targets live; text scanners
  structurally cannot see that class (238 of 459 Requo candidates).
- **Scoped unknowns instead of guesses.** Undetected dynamic access widens
  exactly file/module/package/repo; unparsed, generated, and public-API
  symbols are never candidates; framework protection is dependency-gated
  with per-stem export lists.
- **Verified deletion with receipts.** Baseline → apply → check → compare,
  bisection/revert, content-addressed receipts, and build evidence that can
  only add liveness. Detection stops at "looks unused"; Shrike states what
  was checked.

## Caveats

- Two findings (§4 filter, §5 blocked source) are code-read inferences from a
  read-only audit, not executed proofs. Confirm with a test before citing
  either as a bug.
- Overlap with the Requo report is intentional where noted (§3 especially);
  the classes in §1, §2, §8 and the oversized-file guard in §4 are the
  PhilFacilities report's additions.
- Runtime behavior was not probed; verdicts derive from code, docs, and
  fixtures at the audited revision.
