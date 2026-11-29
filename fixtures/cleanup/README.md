# Cleanup fixtures

`basic` has one entry (`src/index.ts`) that imports `used`. `src/dead.ts` is
unreachable and its export is unreachable, so the unified projection emits an
`unused-file` and an `unused-export` candidate, both `proven`.

`all-dead-clones` enables the duplicate projection. Two unreachable files
contain the same function body, so the clone analysis finds one group whose
instances are both already deletion candidates. The deletion subsumes the
clone; the projection emits only the four file and export candidates and no
`merge-duplicate` work item.

`dead-branches` has a live entry with three guards: `if (false)` with no
alternate, `if (true)` with an alternate, and a runtime flag. Only the two
literal shapes are reported, each with an exact removal span; the runtime flag
is not a dead branch.

False-positive control: `src/used.ts` is imported by the entry and must not
appear. The fixture pins the candidate subject, kind, action, and confidence,
not just a count.
