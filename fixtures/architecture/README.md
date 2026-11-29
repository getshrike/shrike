# Architecture fixtures

`cycles` imports two files from each other. The graph reports a module SCC and a
function SCC for the same pair; the architecture report merges them into one
file cycle and reports its shortest closed symbol path. `zones` places `ui` and
`data` in separate zones and gives `ui` no permission to import `data`,
producing one boundary violation for the file pair. `policy` forbids
`child_process` only under `src/client/**`; the same import under `src/server/**`
must not be reported.

False-positive control: `cycles` has no zones configured, so it must not emit
`unknown_zone` diagnostics, `zones` has no cycle, and `policy` must report one
violation even though no zone matches the file.
