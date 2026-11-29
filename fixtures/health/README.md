# Health fixtures

`basic` pins the documented cyclomatic and cognitive rules. `classify` has
three nested `if`s and a ternary; `add` is a flat function. The threshold is
lowered to 2 so the complex function is reported without depending on the
default threshold.

False-positive control: `src/simple.ts` must stay below the threshold. Health is
a refactoring signal and never creates a deletion candidate.

`crap` supplies a per-function coverage record and host churn. With zero
coverage and cyclomatic 2, CRAP is `2^2 + 2 = 6`, or 60000 basis points; four
commits make the hotspot score `2 × 4 = 8`. Without a coverage record the CRAP
field is absent, not zero.
