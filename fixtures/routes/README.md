# Route fixtures

`basic` is a Next App Router project with two routes. The build evidence
records `/kept` and its file, so `/kept` shipped. `app/orphan/page.tsx` is
absent from the full route manifest, which is the only evidence that a route
did not ship.

The projection reports `app/orphan/page.tsx` as an `unused-route` /
`remove-route` candidate at `blocked` confidence. A route is a public URL
surface, so removal is a product decision: the candidate carries a blocking
`route` gap, `plan` never batches it, and `clean` rejects route cleanup.

`orphans` exercises the route-caller analysis under `--with routes`. The page
calls `/api/live` (live), `/api/dynamic/status` through a live dynamic template
(blocker), and dead code in `src/dead.ts` calls `/api/views` (dead-only) and
`/api/dynamic/status`. `/api/external` has no in-repo caller and stays
protected because external clients can call it. The build manifest lists every
route, so the ordinary build-diff projection reports nothing; the caller
analysis reports `app/api/views/route.ts` as a blocked `unused-route` with
`route` and `external-caller` gaps, and emits a `route-callers-incomplete`
diagnostic for the dynamic caller scope.

Route analysis is advisory and report-only. A route is never batched or
deleted automatically; confirm no external client depends on it before a
reviewed removal.

Run the fixture gate with `node scripts/check-cleanup-fixtures.mjs`.
