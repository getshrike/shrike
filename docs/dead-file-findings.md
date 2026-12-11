# Dead-file findings from a polyglot repo (field evidence)

Evidence gathered 2026-12-10 while running dead-code deletions in the
PhilFacilities repository: a Python 3.12 workspace (~570 `.py` files plus
migrations and scripts) with a Next.js TypeScript website (104 files under
`src/`). Scans used `vulture` (at 60% and 80% confidence), extended `ruff`
checks, a whole-tree grep adjudication step, and a custom TypeScript
import-graph scan. Every deletion was grep-verified across Python, TS, shell,
and config files, then proven against the full test suite (865 → 892 tests,
all green after each batch).

This doc records what actually looked dead, what was dead, and what only
looked dead. It is field evidence for accuracy work on detection; design
decisions belong in [how-it-works.md](how-it-works.md) and
[invariants.md](invariants.md). The resulting accuracy recommendations are in
[dead-file-accuracy-philfacilities.md](dead-file-accuracy-philfacilities.md).

## 1. Name occurrence is a weak signal; frameworks inject the uses

`vulture --min-confidence 60` reported 276 candidates. Almost all were false
positives caused by framework semantics that name search cannot see:

- FastAPI route handlers (~40 functions) are called by the framework router.
- Pydantic model fields (~80 "unused variables") are serialized by the schema.
- SQLAlchemy columns and dataclass fields consumed via `dataclasses.asdict`.
- `HTMLParser` subclass methods (`handle_starttag`, `handle_data`, …) invoked
  by the stdlib parser loop.
- A SQLAlchemy `@event.listens_for` callback that name search flags as dead
  but the event system calls on every connection.

At `--min-confidence 80` the same scan reported **zero** findings — every real
dead definition sat at 60% because a test or a framework referenced its name.
Confidence derived from name occurrence ranks the safest deletions (no
references at all) above the most common real class (test-only references),
which is exactly backwards for deletion workflows.

## 2. Test-only-used production code is the dominant real class

Four production functions plus one whole class were used only by tests:

- `fetch_many` (async gather wrapper) and the entire `AsyncHttpAcquirer`
  class (109 lines): every connector uses the synchronous acquirer; the async
  path was documented as "wiring still in progress" and never landed.
- `_native_batch` property: tests asserted an alias; production reads the
  underlying field directly.
- `load_boundary_index`: a Shapely-based loader superseded by a set-based SQL
  implementation; production never called it.
- `build_blocked_register`: superseded by newer report builders driven by
  normalized state; it filtered on retired vocabulary.

Grep says "used"; reachability from production entries says "dead". Deleting
any of these required rewriting the tests that referenced them — the tests
were protecting the dead code's existence, not behavior users rely on. A tool
that treats tests as entries will miss this class entirely; a tool that
ignores tests will flag legitimately test-pinned public APIs. Reporting both
reachability views (with-tests and production-only) is the honest output.

## 3. Defined-ahead vocabulary looks dead and is partly load-bearing

Seven aggregate constants in the canonical taxonomy module (ownership-type
groupings, authority levels, coverage scopes, role types, relationship types,
venue categories, and a 49-entry `FUNCTION_CODES` tuple) had exactly one
reference each: their own definition. But the module documents itself as the
single source of truth whose values may exist before any consumer does.

Adjudication differed per constant:

- `RELATIONSHIP_TYPES` had an exact literal duplicate in a DB check
  constraint — wired to the constant (the constraint now builds from it).
- The ownership groupings had near-duplicate subsets with different semantics
  in refinement code (4 of 6 and 5 of 7 members); wiring would have changed
  behavior, so the aggregates were deleted and the members kept.
- `FUNCTION_CODES` was kept and made load-bearing with a membership test.
  That test immediately found real drift: three codes the taxonomy lacked
  (`CORRECTIONAL_CUSTODY`, `RAIL_TRANSPORT`, `PUBLIC_LAND_HOLDING`) and one
  adapter variant (`HOUSING` vs canonical `HOUSING_SERVICE`). All five are
  now resolved and the drift set is pinned empty.

Lesson: "unreferenced" splits into *abandoned*, *canonical-ahead-of-use*, and
*drifted*. Only a membership/invariant check (not reachability) separates
them, and the fix is often to grow the vocabulary or align the literal — not
to delete either side.

## 4. Dynamic and out-of-language references hide real uses

Several "unused" helpers were used only from outside the Python import graph:

- SQL-builder helpers referenced exclusively by Alembic migration files.
- A reporting helper referenced by name from shell scripts (`db_restore_verify.sh`).
- Search-term SQL builders referenced only by migrations that recreate views.

A scanner confined to one language's import graph flags all of these. The
fix used here was whole-tree grep including `.sh`, `.toml`, and migrations —
but note the asymmetry: string references rescue helpers from false
positives, while no string-reference evidence can prove a negative.

## 5. TypeScript: alias and entry resolution decided everything

A first-pass import-graph scan of the website reported 60 of 104 source files
as unreferenced — including obviously live components (`site-header`,
`facility-atlas`). Two resolver bugs caused it: `@/` path-alias imports were
skipped (only relative specifiers were followed), and Windows path
canonicalization mismatched file identities. After handling `@/` aliases,
`.js` → `.ts` extension mapping, and index resolution — and treating
Next.js `src/app/**` filesystem routes as entries (they have no importers by
design) — the corrected scan found **zero** dead files.

In other words: the entire accuracy of whole-file detection in this repo
hinged on alias/extension/entry resolution, not on the graph algorithm.
Export-level deadness inside live files was not scanned (see §7).

## 6. Tool robustness on large generated files

`knip` (via its oxc parser) crashed on this repository with an
array-buffer allocation failure, before producing any output. The repo
contains an 8,133-line generated OpenAPI TypeScript schema and large static
atlas GeoJSON assets. A dead-code tool that dies on generated or oversized
inputs reports nothing at all — worse than a partial result. Generated-file
detection, size guards, and graceful per-file degradation are accuracy
features, not performance polish.

## 7. Whole-file deadness underreports; symbol-level is where code dies

The website had zero dead files but the Python side had ~330 deletions worth
of dead functions and constants inside otherwise live files (two verified
batches, plus the 130-line async acquirer class). Whole-file verdicts are
the safest to act on and the rarest in agent-written code, where the typical
leftover is a helper, an export, or a constant whose caller was deleted.
Symbol-level results need framework-aware entry modeling (§1) to stay honest;
file-level results need alias-accurate resolution (§5) to stay honest. Both
granularities are needed, labeled as such.

## 8. Verified deletion is the ground truth that closes the loop

Every batch above was deleted only after whole-tree grep adjudication, then
proven by the project's own suite: Python 865 → 892 tests passing across the
session, `ruff` clean, import-boundary and layout checks green, and
`cargo check` clean for the Rust deletions. Two adjudications were reversed
by evidence during the process (a "dead" function turned out to be a
framework event listener; a taxonomy tuple turned out to be load-bearing
vocabulary). The deletion candidates that survived were mostly the boring
ones: constants with one reference (their definition), wrappers around
one-liners no caller used, and loaders superseded by set-based replacements.

## Summary table

| Signal | Count in this repo | Genuine dead |
| --- | --- | --- |
| vulture ≥80% confidence | 0 | — |
| vulture 60% confidence | 276 candidates | ~24 clusters (~330 lines) |
| ruff unused imports/vars | 0 | — |
| TS whole files (naive resolver) | 60 flagged | 0 (resolver bugs) |
| TS whole files (alias-aware) | 0 flagged | 0 |
| Hand-adjudicated test-only production code | 5 (incl. 1 class) | 5 |

The gap between flagged and genuine is the accuracy problem. Closing it
needs entry modeling for frameworks, alias/extension-accurate resolution,
production-vs-test reachability views, generated-file handling, and a
vocabulary/membership check for defined-ahead constants — each demonstrated
above by at least one concrete case.
