# Dead-file fixtures

`basic` exercises the opt-in cascade for tests, stories, and fixtures:

- `src/dead.test.ts` imports only code that is live solely because tests
  import it, so it is a `dead-test` candidate.
- `src/__fixtures__/dead-sample.ts` is imported only by that dead test and
  imports the same test-only code, so it is an `unused-fixture` candidate.
- `src/live.test.ts` imports `src/live.ts`, which the production entry reaches,
  so it is not a dead test.
- `src/__fixtures__/live-sample.ts` imports dead code; its consumer file is
  live, so the fixture file is not a candidate. Its `liveSample` export is
  referenced only by the dead `testLive` function, so the export is an
  ordinary `unused-export` candidate under symbol-attributed imports.
- `src/button.stories.tsx` is a Storybook entry, so the framework protects it
  even though it imports the same dead module.

The `src/live.test.ts#testLive` unused-export candidate is an ordinary helper
export, not a test entry; it is included so the fixture pins the full
projection.

False-positive control: the live test, the live fixture consumer, and the
Storybook entry must not appear as dead-file candidates.
