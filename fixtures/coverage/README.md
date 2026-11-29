# Coverage fixtures

`basic` joins an Istanbul `coverage-final.json` to the analyzed symbols.
`covered` has a positive statement count, `uncovered` has zero, and every
symbol in `src/b.ts` has no coverage record.

False-positive control: a missing record is `unknown`, never `uncovered`, and
coverage never creates a cleanup candidate. It can only add liveness evidence
that blocks deletion.
