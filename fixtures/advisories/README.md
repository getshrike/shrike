# Advisory fixtures

- `imports/`: opt-in import-path consistency fixture. `@/lib/utils` is the
  canonical `components.json`/`tsconfig.json` spelling; `src/features/relative.ts`
  uses the relative spelling of the same module. Advisories only; never
  deletion candidates.
