# Route fixtures

`basic` is a Next App Router project with two routes. The build evidence
records `/kept` and its file, so `/kept` shipped. `app/orphan/page.tsx` is
absent from the full route manifest, which is the only evidence that a route
did not ship.

The projection reports `app/orphan/page.tsx` as an `unused-route` /
`remove-route` candidate at `blocked` confidence. A route is a public URL
surface, so removal is a product decision: the candidate carries a blocking
`route` gap, `plan` never batches it, and `clean` rejects route cleanup.
