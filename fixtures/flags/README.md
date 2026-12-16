# Flag fixtures

`static` defines a literal boolean that is never read. `env` reads two
`process.env` names once each. `dynamic` indexes a flag map with a variable, so
the file is reported as dynamic and no flag in it is retirable.

False-positive control: `dynamic` must produce zero flags and a
`dynamic_flag_access` diagnostic. A dynamic read blocks retirement for the whole
file rather than guessing a name.

`identical` has two branches with the same body, so `LEGACY` is retirable for
`identical-branches` but the branches stay advisory: collapsing them is a
rewrite, not a deletion.

`empty` has an empty live branch, so `EMPTY_BRANCH` is retirable for
`empty-branch` and the whole `if` statement has a removal span. A flag whose
guard contains a symbol the reachability pass already proved dead gains the
`guards-dead-code` reason from the engine annotation; a flag that merely sits
inside a dead function does not.

`internal` has one bool constant read inside its module and one genuinely
unread constant. Only the unread constant carries `defined-never-read`;
the internally read constant stays in the report as a known literal only.
`same-name` declares the same constant name in two files where only one file
reads it; the name is not reported as `defined-never-read` because the
focused file analysis must keep same-name declarations distinct.
