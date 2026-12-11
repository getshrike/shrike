# Dead-code findings from a large Next.js app (Requo field report)

Field report from manually cleaning dead code in Requo (single Next.js app,
~1,960 analyzed files, 12,756 symbols) across several months of agent-driven
change, cross-checked against a Shrike `scan --json` run on the cleaned tree.
Numbers below are from that scan unless stated otherwise.

## Headline divergence: text scan vs graph scan

A home-grown dead-export scan (textual reference counting) converged to a
fixed point of **3 deletable exports**. Shrike's graph scan on the same tree
reported **459 deletion candidates (3,780 lines)** plus **12 unused files**
and **600 internal-only exports**. The gap is not random error; it is one
systematic blind spot:

- **238 of 459 candidates are re-export aliases.** A barrel line such as
  `export { streamWithFallback } from "./router"` counts as a "reference" to
  `streamWithFallback` for a text scanner, so the alias looks used forever.
  Graph reachability asks the sharper question: does any entry import the
  alias *through the barrel*? Spot-checks say usually no — importers go
  straight to the origin module (`@/lib/ai/router`), leaving the barrel
  alias dead while its target stays live. `lib/ai/index.ts` alone carries 97
  such aliases; `lib/plans/index.ts` carries 22.

Manual waves before the Shrike comparison had already removed 296 exports +
142 orphan files, then 63 + 36, driven by the same textual scan — useful,
but structurally incapable of seeing class (1) below.

## Taxonomy of deadness actually found

1. **Dead barrel aliases (238).** See above. `lib/ai/index.ts` (97),
   `lib/plans/index.ts` (22), `components/marketing/solutions-data.ts` (9),
   `features/admin/types.ts` (7). Safe patch shape: remove the specifier,
   keep live siblings (`export { live, dead }` → `export { live }`).
2. **Whole unused files (12).** `features/approvals/snapshots.ts` (a 9-line
   leftover stub no module imports), `features/change-orders/schemas.ts`,
   one-off operational scripts (`scripts/backfill-*.ts`,
   `scripts/bootstrap-admin.ts`, `scripts/mark-migrations-applied.ts`,
   `scripts/generate-config-defaults.ts`, two marketing one-offs), a stray
   root script whose filename begins with a space (`" announce-life.mjs"` —
   leading-space filenames also break naive shell tooling), and
   `tests/support/mock-model.ts` (dead sibling in a directory whose other
   files are live).
3. **Design-system exports unused in-app (40 in `components/ui/`).**
   shadcn-style primitives (`AvatarBadge`, `CommandSeparator`,
   `NavigationMenuLink`, `PaginationPrevious`, …) exported as a library
   surface but never rendered. Dead by use, public-API by intent — a policy
   call, not a fact.
4. **Internal-only exports (600).** Exports referenced only inside their own
   file (or its split siblings). The export is the dead weight; unexporting
   is mechanical and safe. Many are split leftovers: a symbol became
   exported for a barrel that later moved.
5. **Split fallout: orphaned imports.** Every large-file split in this
   session initially stranded 40–210 unused imports in the new modules.
   Cheap to fix, pure noise in review if not pruned in the same change.
6. **Config-indirection hiding deadness.** Sixteen single-use getters in
   `lib/config/` looked load-bearing because they existed; each had exactly
   one caller and the config value was a literal. Deleted after explicit
   owner authorization, together with the now-unneeded barrel.
7. **Test-support dead code (21 candidates under `tests/`).** Fixtures and
   mocks outlive the tests that used them; whole-file and symbol-level.
8. **Duplicate families — live, but twice (found by consolidation, not
   deletion).** Dead-code analysis cannot see these because both copies
   have disjoint live importers. (a) ~40 BoardUI modules
   (`components/base/*`, `components/application/`,
   `components/foundations/`) duplicated the `components/ui/*`
   primitives with identical DOM/classes/props, differing only in
   styling wrapper (`cx` vs `cn`) and path; resolved by recreating
   them 1:1 under `components/shared/*` and deleting the old families.
   (b) Eight per-domain status tone → class maps (222 `!important`
   tokens) duplicated one concept as data literals; consolidated into
   the single `StatusBadge` map, now enforced by `audit-status-tokens`.
   Duplicate detection needs structural (JSX shape/classes/props) and
   literal-map similarity, not just duplicated function bodies — see
   companion accuracy doc §12.

## False positives and judgment calls

- **`public/sw.js` flagged "unused file" — false positive.** It is
  registered by string URL: `navigator.serviceWorker.register("/sw.js")`
  (`features/notifications/push-client.ts`) and referenced as a header
  source in `next.config.ts`. No import edge exists; the reference is a
  string. Default scan missed it; the opt-in assets surface apparently
  does not cover service-worker registration by default.
- **Schema relations correctly blocked by Shrike; the manual scan was
  wrong twice, in opposite directions.** `assistantSessionsRelations`,
  `assistantMessagesRelations`, and `dataExports` (Drizzle) were not
  candidates in Shrike's output: `lib/db/schema/index.ts` is consumed
  as a namespace import used as a value, which produces an `unknown`
  edge that blocks deletion. Post-scan, on manual-scan evidence, the
  owner authorized deleting all three. `dataExports` dropped safely
  (no table/policy/view referenced it; deleted with idempotent
  migration `0051_left_microbe`). The two relations were restored the
  same day: `db.query.assistantSessions` relational typing collapses
  to `never` without them — they are load-bearing through schema-object
  registration despite zero name references, and remain the manual
  scan's permanent DELETABLE=2 steady state. Both outcomes argue for a
  specific auditable block reason (`orm-schema-registration`) over a
  bare `unknown` — companion accuracy doc §11.
- **Manual/ad-hoc scripts.** Several `scripts/*.mjs` files are run by hand
  with no `package.json` entry and no importer. "No entry, no edge" is
  true and still not proof of deadness.
- **Diagnostic noise.** 202 of 207 diagnostics were
  `absent_component_prop` warnings (an optional prop not supplied at a
  known render site). Individually true, collectively unactionable; they
  drown the signal in the summary.

## Process findings (what verification had to catch)

- **Path-keyed exemptions break silently on splits.** Two audit scripts
  key exemptions/allowlists by file path (tenant-boundary `ACTION_ALLOWLIST`,
  color-system exact-literal exemption). Splitting a file without moving
  its entry fails CI (`check:seo`) or, worse, passes vacuously. The fix is
  procedural: allowlist moves ride in the same change as the split.
- **Server-action splits cannot hide behind a barrel.** `"use server"`
  modules split per-action-group with callers migrated to the new paths;
  a barrel re-exporting actions across the client/server boundary is the
  wrong shape. Shrike's boundary diagnostics (`mixed_client_server_barrels`)
  target exactly this; worth a fixture.
- **Baseline-vs-post proof per split is non-negotiable.** Every split above
  was verified with identical targeted-suite results before and after
  (integration suites for DB-touching code, component suites for UI),
  because typecheck alone does not prove behavior preservation.
- **Provenance matters for deletes.** The schema-parity exports split on
  evidence: two are deletable by every local signal and are load-bearing
  through registration (`db.query.*` typing); one was safely dropped on
  migration-level evidence. "No witness" needs a companion "blocked
  because" reason engineers can audit — Shrike's blocked-with-reason
  model is the right shape here, and the reason should name the
  evidence that would override it (companion §11).
- **Test witnesses are not production witnesses.** The admin manual
  plan-override action had zero production callers — its only witness
  was an integration test. Deleting it was correct, but the test had to
  be rewritten onto direct DB writes to preserve its assertions. A
  `test-only-witness` reason naming the test file(s) would surface that
  judgment instead of hiding it (companion §13).

## Numbers

| Measure | Manual text scan (fixed point) | Shrike scan (same tree) |
| --- | --- | --- |
| Deletion candidates | 3 symbols | 459 symbols / 3,780 lines |
| Unused files | (not tracked) | 12 |
| Internal-only exports | (not tracked) | 600 |
| Diagnostics | n/a | 207 (202 `absent_component_prop`, 5 `asset_import`) |
| Graph size | n/a | 1,960 files, 12,756 symbols, 37,626 edges, 1,218 entries |

Post-action steady state (2026-12-11): the manual text scan converges
to DELETABLE=2 (the two registration-witnessed relations, accepted);
of Shrike's 459, ~188 remain, all owner-dispositioned keeps
(`components/ui/**` library surface, manual `scripts/**`,
`emails/templates/**`, `tests/support/**`, held admin detail
components) — revisit only if the witness-blindness gaps in companion
§9/§10 are fixed or a class policy changes.

Bottom line: on a barrel-heavy Next.js app, alias-level graph analysis
finds an order of magnitude more removable dead weight than export-level
text scanning, and its false positives concentrate in string-referenced
public assets and library-surface exports — both fixable with narrower
entry recognition, detailed in the companion accuracy document.
Duplication is the remaining blind spot on both sides: live-but-twice
families (taxonomy #8) need structural/literal clone detection, not
reachability.
