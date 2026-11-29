# Duplication fixtures

Each scenario is a small repository under its own directory, run by
`scripts/check-duplication.mjs` through the `dupes` engine command against a
clean cache. The manifest's `expect` block is the deterministic expectation;
there is no separate `expected.json`.

## Scenarios

- `exact` — a Type-1 copy across two files. One group, two instances.
- `renamed` — a Type-2 copy whose identifiers differ. Token normalization keeps
  it in one group.
- `near` — a Type-3 copy with one changed line. Only `near: true` reports it.
- `jsx` — the same JSX element tree in two components; JSX text and tags are
  tokenized like any other syntax.
- `literals` — template literals are one token; `mild` collapses them to a
  placeholder and `strict` compares the raw text.
- `regex` — a regex literal containing braces and a slash next to division.
  The lexer must not split the regex into code tokens.
- `family` — three files sharing two clone groups. Groups that share files are
  reported as one family.
- `public-api` — the live instance is in `publicApi`, so the group stays a
  merge candidate and never authorizes a deletion.

## False-positive controls

- `short` — two similar functions below `minTokens` produce no group.
- `boilerplate` — common imports and setup repeated on purpose stay below the
  threshold and produce no group.
- `generated` — every instance is in `generated`; the group is dropped and a
  `generated_file` diagnostic is emitted.
- `unparsed` — every instance has a parse error; the group is dropped and an
  `unparsed_file` diagnostic is emitted.
- A clone group entirely inside one dead symbol is subsumed by the symbol's
  deletion candidate; the cleanup projection test
  `clone_inside_a_dead_symbol_is_subsumed_by_deletion` pins that rule.

## Determinism

Groups sort by descending lines, descending instances, then fingerprint.
Instances sort by file and start byte. Running the same fixture twice produces
byte-identical JSON, and the report never contains an absolute path.
