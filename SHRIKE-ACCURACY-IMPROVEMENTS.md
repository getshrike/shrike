# Improving Shrike's accuracy: evidence from Requo

Companion to `DEAD-FILES-FINDINGS-REQUO.md`. Method: ran
`shrike scan --json` (v1.7.0, engine from `packages/platform/linux-x64`)
against Requo after a manual cleanup campaign, then spot-checked
candidates against real import sites. Shrike found 459 candidates /
3,780 lines where a text scan found 3 — mostly real. The items below are
the accuracy gaps the Requo evidence actually supports, ordered by
expected false-positive reduction. Pipeline references use the crate
map in `docs/architecture.md` (parse → resolve → graph+entries →
reachability → delta → SCC/cascade → batches → verify).

**Post-scan update (2026-12-11).** The 459 candidates were acted on:
barrel aliases deleted in typecheck-verified batches (with the §9/§10
restorations), 16 single-use `lib/config` getters plus barrel deleted
with owner authorization, and ~188 candidates remain — all dispositioned
by the owner as keep (2026-12-10): `components/ui/**` library surface,
manual `scripts/**`, `emails/templates/**` + `tests/support/**`
(dynamic/tooling paths), and the held admin detail components (§9).
Later deletions outside the scan (the unused admin plan-override action
and the `dataExports` table, migration `0051`) plus the duplicate-family
consolidations (§12) add three findings the original scan could not
produce; they are appended as §11–§13 below.

## 1. String-referenced public assets should be entries by default

`public/sw.js` was reported as an unused file. It is live:
`navigator.serviceWorker.register("/sw.js")` in
`features/notifications/push-client.ts:54`, plus a `/sw.js` header source
in `next.config.ts`. The assets surface (`--with assets`) is opt-in and
did not save it in a default scan.

Suggestions:

- In `shrike-graph` entry detection, treat these as entry edges in the
  default pass, not opt-in analyses:
  - `serviceWorker.register("<literal>")` matching a `public/` file.
  - `<link rel="manifest"|"icon">`, `src`/`href` literals in JSX/HTML
    pointing at `public/` paths.
  - Next config `headers()`/`rewrites()` source strings that resolve to
    files under `public/` (config parsing already happens in
    `shrike-graph/src/config/`).
- Keep the opt-in surface search for env/i18n/config keys; asset *file*
  liveness by literal reference is cheap and unambiguous.

Fixture suggestion: `fixtures/dead-files/` case with a service worker
registered by string — currently `basic` only.

## 2. Split the "no witness" reason for re-export aliases

All 459 candidates share one reason string. For the 238 re-export
aliases, triage quality depends on one bit the report does not surface:
**is the alias's target live through another path?** In Requo both
spot-checks (`streamWithFallback` via `lib/ai/index.ts`,
`DASHBOARD_NAV` via `dashboard-sidebar.tsx`) were alias-dead /
target-live-through-direct-import — the safest deletion class there is,
and the patch (remove specifier only) is already alias-scoped.

Suggestions:

- Emit distinct reasons: `alias-dead-target-live`,
  `alias-and-target-dead`, `symbol-dead`. The graph already knows;
  `shrike-delta` cascade closure computes the latter.
- Batching: alias-only batches can be verified with typecheck alone and
  are near-zero risk; symbol deletions deserve the full check tiers.
  Reason-aware batching in `shrike-plan` would make `clean` output
  reviewable at Requo's scale (459 items will never be reviewed as one
  list).
- Surface the target's witness count in `why`/`explain` for aliases.

## 3. Recognize library-surface directories (design systems)

40 candidates are unused exports in `components/ui/` (shadcn-style
primitives: `AvatarBadge`, `CommandSeparator`, `SelectGroup`,
`PaginationPrevious`, …). These files are a public API by convention —
the project may add usages later, and upstream syncs overwrite local
deletions. Deleting them is technically correct and practically churn.

Suggestions:

- Config: `publicApiGlobs` (e.g. `components/ui/**`) marking matched
  exports `publicApi: true` in the snapshot. The snapshot already has
  the field; it is false for every Requo file today because nothing
  sets it from convention.
- Heuristic default (configurable): a directory named `ui` under
  `components/` whose files export compound components via barrel-free
  direct exports. Downgrade such candidates to advisory
  (`internalOnly`-style) rather than deletion candidates.
- At minimum, report them as a separate candidate class
  (`library-export`) so users can include/exclude by policy.

## 4. `absent_component_prop` needs a relevance gate

202 of 207 diagnostics in Requo are this warning (sample: optional
`className` not supplied at a known render site). True and useless at
scale; it also dominates `diagnosticsSummary`, hiding real findings.

Suggestions:

- Fire only when the prop is absent at **every** known render site
  **and** has no default in the component body (i.e. the prop is
  genuinely dead), or when the component is itself a candidate.
- Aggregate per (component, prop) instead of per site, and cap shown
  samples in the summary projection.

## 5. Manual scripts: tier by invocation evidence

61 candidates under `scripts/`, including whole files
(`record-landing-walkthrough.mjs`, `extract-windows-cursors.mjs`,
several `backfill-*.ts`). Some are genuinely dead; others are run by
hand. Package.json script references are already entry evidence;
extend weak-entry detection to: README/docs command mentions
(`node scripts/x.mjs`), and shebang + executable bit as a
"manual entry suspected" tier between candidate and blocked.

Adjacent hygiene diagnostic worth adding: **filenames with leading/
trailing whitespace** (Requo had `" announce-life.mjs"` at repo root,
flagged as 7 candidates). It breaks naive shelling and is never
intentional.

## 6. Promote `internalOnly` in the lean report

The lean `scan --json` projection omits `internalOnly` (600 symbols in
Requo) and `unusedFiles` (12) — both were only visible inside
`snapshot`. These are the highest-precision, lowest-risk cleanups
(unexport; delete file) and the most common split fallout in agent code.
Surface counts in the lean summary even when the full lists stay
opt-in behind `--with-graph`.

## 7. Delta fixtures for the splits agents actually do

Requo's session was ~20 large-file splits. The shapes that stress
accuracy most:

- Server-action barrel → per-module `"use server"` files with caller
  migration (boundary diagnostics must not fire on the result;
  tenant-boundary style path-keyed allowlists in user audits are out of
  scope, but `mixed_client_server_barrels` should stay silent).
- Barrel → section modules with a path-stable re-export main
  (alias-dead detection must not flag the re-exports that *are*
  imported through the barrel).
- Entry-point-adjacent config: Drizzle schema barrels consumed as
  namespace imports (`lib/db/schema/index.ts`) already produce an
  `unknown` edge that correctly blocks relation deletions — add a
  fixture so this stays true (a schema file treated as pure dead code
  by a future resolver change would be a breaking false positive).

`fixtures/delta` exists; these three shapes would cover the observed
agent-workload distribution better than current coverage suggests.

## 8. Cache hygiene in analyzed repos

Requo's `.shrike/cache/` (manifests + snapshots, several MB) sits
untracked in the working tree and pollutes `git status` dogfooding
loops; `shrike init` writes the ignore entry, but a scan-only user
gets cache files with no guidance. Detect `.shrike/cache` present
without a matching `.gitignore` entry and emit an advisory diagnostic
(`cache` category) from `scan`. Small thing; removes daily friction
for evaluators.

## 9. Type-only imports do not witness re-export aliases (found by acting on the scan)

Post-scan verification (deleting the 459 candidates' barrel aliases in
batches, typecheck as the oracle) exposed a systematic false-positive
class: **`import type { X } from "<barrel>"` does not count as a witness
for the alias `X`.** Four aliases had to be restored after `tsc`
failed without them: `SolutionFaq`
(`components/marketing/solutions-data.ts`, consumed by
`import type` in `solutions-shared.tsx`) and `AdminUserDetail`,
`AdminInquiryDetail`, `AdminInvoiceDetail`
(`features/admin/types.ts`, consumed by `import type … as …Payload`
in admin detail components). A re-scan re-flags all four. Type-only
imports are edges for every other purpose (the targets' declarations
stay live), so alias reachability should count them — or at minimum
exclude `export type` aliases whose names appear in any `import type`
statement in the graph.

Related cascade observation: removing dead aliases orphaned six
declarations whose only incoming edge was the dead alias
(`checkUsageLimit`, `ModelQuotaLimits`, `getUpgradeCtaLabel`,
`isUsageLimited`, `usageLimitLabels`, `UpgradeNoticeButton`). Both
tools found them on the *next* pass. `shrike-delta`'s cascade closure
should propagate alias-death to targets in the same analysis when the
alias is the target's sole witness — one-pass convergence instead of
delete-rescan-delete loops.

Also observed: the three restored admin type aliases' sibling
*components* (`AdminUserDetail` function in `admin-user-detail.tsx`,
etc.) were themselves flagged as candidates. If those components are
rendered only via routes/pages the entry detector missed, that is a
separate entry-detection gap worth a fixture; if they are genuinely
unrouted, they are candidates the type-alias restoration must not
shield. Either way they need a human look, not a batch delete.
(Disposition, 2026-12-10: owner confirmed keep — the components are
held pending a routing investigation, so a re-scan flagging them is
expected noise until that investigation concludes.)

## 10. Dynamic `await import()` destructured witnesses are missed

Acting on the same scan surfaced a second witness-blindness class,
distinct from §9's type-only imports: **destructured dynamic imports**
do not count as witnesses. Live code deleted in error and restored
after `tsc` failures:

- `getEmailProviderQuotas` — `const { getEmailProviderQuotas } = await import("@/lib/email/provider-quotas")`
  in `features/admin/queries-emails.ts`. The whole 278-line module was
  flagged (all exports+internals), i.e. the dynamic edge was the only
  inbound edge and it was invisible.
- `evaluateScopeSendGate`, `getEditableScheduleForQuote` —
  `await import(...)` destructures in `features/quotes/mutations-send.ts`.
- `defaultInvoiceEmailTemplate` / `defaultQuoteFollowUpTemplate` —
  same pattern in `features/settings/mutations-business.ts`.
- `acceptScheduleForQuote` — same pattern in
  `features/quotes/mutations-response-accept.ts`.

Dynamic import is idiomatic in this codebase for lazy/cold paths
(admin queries, send gates), so the blind spot hits real features,
not curiosities. Suggestions: treat `await import("<literal>")`
destructures as ordinary import edges in `shrike-syntax` summary
collection (the literal specifier is static; only the binding form
differs), and treat the imported module's exports as witnessed by
name. A fixture with a destructured dynamic import as a symbol's sole
witness would lock this in. Note the asymmetry with §9: there the
edges existed but were type-only; here the edges are value edges
the summary layer appears not to record at all.

## 11. ORM relational registration is a witness the name graph cannot see

Post-scan, the two assistant Drizzle relations
(`assistantSessionsRelations`, `assistantMessagesRelations`) were
deleted on manual-scan evidence and **restored the same day**:
`db.query.assistantSessions` relational typing in the session service
collapses to `never` without them. The exports have zero name
references — their witness is registration: they are collected into
the schema object handed to the ORM, and consumed through the
relational query namespace (`db.query.<table>`), never by importing
the symbol. Shrike's unknown-edge block (§7's fixture shape) kept
them out of the candidate list, which was correct; the manual text
scan's DELETABLE=2 steady state is exactly this pair, accepted as a
permanent false positive there.

The sibling case proves the block must stay auditable rather than
absolute: `dataExports` sat behind the same unknown edge, yet was
safe to drop — no table, policy, or view referenced it beyond the
declaration — and was deleted with an idempotent migration
(`0051_left_microbe`), owner-authorized on that DB-level evidence.

Suggestions:

- Give the block a specific reason, e.g. `orm-schema-registration`,
  instead of a bare `unknown`: "witnessed by schema-object
  registration; deletable only with schema/migration-level evidence
  (no table/policy/view references)". §9's restored aliases needed
  exactly this kind of companion reason to survive re-scans.
- Fixture: a relation export whose only consumer is
  `db.query.<name>` typing in another module — deletion must be
  blocked with the registration reason, while a sibling table export
  with no registered relations and no DB references stays
  overridable with the migration-evidence note.

## 12. Duplicate families are invisible to dead-code analysis

Both copies of each duplicate below were fully live (disjoint
importers), so reachability had nothing to flag; the waste was
duplication, and consolidation — not deletion — was the fix.

- **Parallel component families.** `components/base/*`,
  `components/application/`, and `components/foundations/` duplicated
  the `components/ui/*` primitives family (~40 modules: same DOM,
  classes, and props, differing only in styling wrapper — `cx` vs
  `cn` — and import path). Resolved by recreating the 40 modules 1:1
  as shadcn-style components under `components/shared/*`, deleting
  the old families, and folding `@/utils/cx` into `cn`. Exact-text
  clone detection misses this class (wrapper and path differ);
  structural comparison (JSX shape + class strings + prop surface,
  modulo wrapper function) would catch it.
- **Parallel data maps.** Eight per-domain status tone → class maps
  (222 `!important` tokens between them) duplicated one concept.
  Consolidated into a single `StatusBadge` tone map, now enforced by
  a repo audit. The clone shapes here are data literals, not code
  bodies — map-shape similarity across files is its own clone class.

Suggestions for `shrike-clones`/`shrike-plan`:

- Group near-duplicate modules/components into a `duplicate-family`
  candidate class (not dead candidates): report the family, the
  pairwise similarity basis (structural vs literal), and a survivor
  suggestion (most-imported copy). Consolidation batches are
  `keep-one-delete-rest` plans, a different review shape from
  alias-specifier deletions (§2).
- Score data-literal maps (object literals with identical key sets /
  value shapes across files) as clone candidates independently of
  function-body similarity.

## 13. Test-only witnesses should not read as production witnesses

The admin manual plan-override action was deleted post-scan: zero
production callers; its only witness was the admin-business-selection
integration suite exercising it. Deleting the action forced the test
onto direct DB writes (selection/tie-break assertions preserved) —
correct, but a plan that treats "test imports it" and "production
imports it" as equivalent hides exactly the judgment the deleter had
to make.

Suggestions:

- Split witness reasons by entry class: `witness:test-only` vs
  `witness:prod`. A symbol witnessed only from tests is a
  `review-test-coupling` candidate — deletable, but the plan must
  name the test file(s) that need rewriting, since prod-only batch
  verification (typecheck alone, §2) will fail on the test suite.
- Fixture: action exported from a feature barrel, imported only by
  one integration test; expected candidate reason
  `test-only-witness` with the test named in `why`.

Related: the 16 deleted `lib/config` getters (§5 of the companion
report) were single-caller passthroughs over literals. A
`single-use-passthrough` reason ("one caller, body is a literal /
identity wrapper") would make inline-and-delete an explicit,
batchable class instead of 16 hand-reviewed deletions.

## What already works (keep)

- **Unknown-edge blocking is correct where it matters.** The three
  Drizzle schema exports behind the namespace-import unknown were
  blocked by Shrike; the manual process later deleted the relations
  anyway and had to restore them the same day (§11), while
  `dataExports` was dropped safely on migration-level evidence.
  Schema-adjacent false deletions are the expensive kind, and the
  fail-closed posture held — §11 asks only that the block carry an
  auditable reason.
- **Alias-scoped patches.** Removing only the dead specifier from
  `export { live, dead }` matches the verified-safe shape spot-checked
  in Requo.
- **Witness-based reasons over heuristics.** "No witness from any
  entry" is auditable via `why`/`proof`; the improvements above are
  about *splitting* that reason, not replacing it.
- **Determinism/snapshot hashes** made this comparison reproducible:
  the same scan twice produced identical candidate sets, which is what
  makes before/after accuracy claims testable at all.

## Suggested evaluation protocol for these changes

Re-run the Requo scan as a regression fixture (the tree is a fixed
point for manual cleanup): target outcomes are `public/sw.js` not
reported, `components/ui/` candidates reclassified (not deleted),
`absent_component_prop` count collapsing by an order of magnitude via
the all-sites gate, the §9 type-only aliases and §10 dynamic-import
symbols no longer flagged, and the remaining ~188 candidates —
owner-dispositioned keeps as of 2026-12-10 (`components/ui/**`,
manual `scripts/**`, `emails/templates/**`, `tests/support/**`, held
admin detail components) — carrying split reasons with alias batches
separable. The §11 relations must stay blocked under an
`orm-schema-registration` reason, and §13 must surface any
test-only-witnessed symbol with its test named. Any candidate *lost*
by these changes should appear in a blocked-with-reason list, never
silently vanish.
