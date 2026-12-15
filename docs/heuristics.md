# Opt-in advisory heuristics (WP-14..18)

Shrike's default analysis proves reachability and dead weight. The probes on
this page are quality and source-of-truth lints that static reachability cannot
prove safely enough to report by default. They are **off by default**, run only
when explicitly enabled in `shrike.config`, emit informational diagnostics
(`actionable: false`), and never create a cleanup candidate, deletion authority,
or blocking gap.

Configure them under `analysis.heuristics`; every key defaults to disabled:

```json
{
  "analysis": {
    "heuristics": {
      "propertyLiveness": false,
      "parallelKeyedLiterals": false,
      "parallelKeyedLiteralMinKeys": 3,
      "fakeExternalStore": false,
      "duplicateConstants": false,
      "duplicateConstantMinLength": 20,
      "duplicateConstantMinOccurrences": 3,
      "duplicateConstantIgnore": [],
      "shadowedTailwindUtilities": false,
      "shadowedTailwindIgnore": [],
      "ignore": []
    }
  }
}
```

All probes operate on live, parsed, non-generated analyzed files; `ignore` holds
repository-relative globs that skip source files. Findings appear in the same
advisory list as `analysis.imports` (`scan --json` top-level `advisories`,
`report --json` `advisories`, plus the diagnostics summary) and never change
the findings exit code.

## WP-14 — Property liveness (`propertyLiveness`)

Two narrow AST checks:

- `unused_object_property`: a local, non-exported object literal bound to a
  variable where a property is never read through static member access or
  destructuring. Any spread, computed access, dynamic index, escaping value,
  export, or unknown use skips the object (fail closed).
- `ignored_component_prop`: a local component whose destructured prop is never
  referenced in its body. The component must be used only as a JSX tag in the
  same file; rest props, JSX spreads, re-exports, and escaped component
  references disable the check.

These are heuristics, not type-flow proofs; keep them opt-in for files that
cross runtime or public boundaries.

## WP-15 — Parallel keyed literals (`parallelKeyedLiterals`)

Reports `parallel_keyed_literals` when two or more object literal variable
initializers share the same literal key set of at least
`parallelKeyedLiteralMinKeys` keys. Computed keys, spreads, duplicates, and
methods opt out. The advisory suggests one source-of-truth map; it never merges
or deletes code.

## WP-16 — Fake external stores (`fakeExternalStore`)

Reports `fake_external_store` for a React `useSyncExternalStore` call whose
subscribe callback is a literal no-op (`() => () => {}`) and whose
`getSnapshot` returns a local constant, non-exported, non-mutated value. Any
mutation, export, or unknown function wiring suppresses the finding. This is a
React correctness lint, not dead-code evidence.

## WP-17 — Duplicated constants (`duplicateConstants`)

Reports `duplicated_constant` when the same string literal at least
`duplicateConstantMinLength` characters long appears at least
`duplicateConstantMinOccurrences` times across live files. Import specifiers,
re-export sources, `require` arguments, property keys, `use client`/`use server`
directives, and `duplicateConstantIgnore` values are excluded. Cross-language
CSS token matching remains deferred.

## WP-18 — Tailwind utility shadowing (`shadowedTailwindUtilities`)

Reports `shadowed_tailwind_utility` when project CSS redefines a known Tailwind
core utility class selector for the detected `tailwindcss` major version
(version 3.4+ or 4.x, using a conservative core utility table). CSS comments and
string contents are ignored; `shadowedTailwindIgnore` holds class names without
the leading dot. Unknown or older Tailwind versions fail closed with no report.
The finding is redundant styling, not dead CSS.
