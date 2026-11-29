# Duplication differential fixture

`src/a.ts` and `src/b.ts` are identical. `src/unique.ts` is different. Shrike
and jscpd both run with `--min-tokens 20 --min-lines 3`; the fixture pins the
unordered file-pair classification so a detector change cannot hide behind
"the tools disagree".

The expected buckets are:

- `pairs`: both tools report the pair.
- `shrikeOnly`: only Shrike reports it.
- `jscpdOnly`: only jscpd reports it.

Update `expected.json` only after reviewing a real behavior change.
