# Guard fixtures

`base` reaches `oldPath` through `caller`. `head` removes the caller and retains
`oldPath` behind `if (false)`. Guard-and-Go reports the retained declaration
with its base witness and the guard line. `feature-flag` keeps the same base
and wraps the retained declaration in `if (useFeature("new-path"))`; a
provider-backed flag is retirement evidence, so the finding is suppressed
instead of reported.

False-positive control: the same rule is exercised by
`fixtures/delta/guard-and-go`; a deletion without a guard is an ordinary delta
item, not a Guard-and-Go finding.
