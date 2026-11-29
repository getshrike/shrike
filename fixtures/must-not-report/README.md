# Must-not-report corpus

Each case is a small package whose listed symbols must never appear in the
engine's deletion candidates. The corpus is the false-positive gate for every
detector: a new protection is only credible when a live symbol stays protected
here.

## Layout

- `manifest.json` is the authored source. Each entry names the case directory,
  the protected symbols and reasons, and optional two-sided expectations
  (`mustReport`, `internalOnly`, `unusedFiles`, `usedFiles`).
- `expected.json` is the deterministic expected-output contract. It projects
  the manifest's expectation fields, sorted by case id.
- `cases/<id>/` contains the package input (`package.json`, `tsconfig.json`,
  source, framework files). The directory name matches the manifest `id`.

`node scripts/check-corpus.mjs` fails when `expected.json` is missing or out of
sync. After editing the manifest, regenerate it with
`node scripts/check-corpus.mjs --write`. The two files are checked together so
a two-sided rule (protected on one side, reportable on the other) cannot drift.

## Adding a case

1. Add `cases/<id>/` with the smallest package that reproduces the rule.
2. Register the case in `manifest.json` with a unique `id`, a `category`, and
   at least one `protected` symbol and reason.
3. When the rule is gated, add the reportable side to `mustReport` (or the
   file expectations) in the same entry.
4. Run `node scripts/check-corpus.mjs` for the static contract and
   `node scripts/corpus-runner.mjs` to run the engine when a binary is
   available. Both run inside `node scripts/check.mjs`.

## Conventions

- Symbol keys are `path#Name`; paths are relative to the case directory.
- Protected reasons are short and describe the framework or language rule, not
  a specific framework version.
- Cases are deterministic: no timestamps, absolute paths, generated IDs, or
  host-specific configuration.
