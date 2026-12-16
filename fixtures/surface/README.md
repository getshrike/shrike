# String-surface fixtures

The surface analysis searches four opt-in families:

- `.env` declarations that no analyzed file reads through a static
  `process.env`, `import.meta.env`, `Bun.env`, or `Deno.env` access.
- Translation keys that no analyzed file passes to a static `t`, `translate`,
  or `formatMessage` call.
- Config keys declared by a sibling JSON schema that no analyzed reader reads.
- Files under `public/` that no live analyzed file references. Asset
  references come from structured source and CSS extraction (JSX attributes,
  static strings/templates, `new URL()`, `fetch()`, CSS `url()`/`@import`) and
  are attributed to graph liveness. A reference from dead code is reported as
  `deadReferrers` rather than protecting the asset; the cleanup path skips a
  dead-referrer candidate until the dead code is gone.

`basic` has one used and one unused key in each family. `dynamic` has a dynamic
env read, translation call, config access, and constructed asset URL; every
family fails closed with a diagnostic and emits no candidate. `assets` covers
graph-aware asset liveness: live JSX/CSS/static-template/query/hash references
stay protected, a prose comment and a dead module reference do not, and nested
public files are handled deterministically.

The search can only prove what the analyzed source reads. An external consumer
(CI, a deployment template, a CMS) can read a key outside that graph, so the
cleanup projection makes every surface candidate `blocked` with a `policy` gap.
`clean` rejects the family flags; `report` and `plan` show the evidence.

Run the gate with:

```bash
node scripts/check-cleanup-fixtures.mjs
```
