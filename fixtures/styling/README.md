# Styling fixtures

`module` imports one class from a CSS Module and leaves the other unreferenced,
so only the unreferenced class is deletable. It also defines two keyframes, two
font faces, and two custom properties. Only the definitions with no reference
anywhere in the stylesheet or the source are deletable; the used ones stay.

`dynamic` reads the module through `styles[name]`, so both classes are reported
as unused with reason `dynamic-class-name` and neither is deletable.

`global` is a plain stylesheet. With `--css-scope global` the unreferenced
class is reported but stays advisory (`global-css-advisory`); only adding
`--allow-unused` makes it deletable, because external HTML, a CMS, or runtime
code may still use a global class.

False-positive controls:

- Dynamic access blocks deletion instead of assuming the literal class names
  are the only reachable ones.
- A keyframes name used by the `animation` shorthand or `animation-name` is
  kept; `var()` in an animation blocks the whole family.
- A font family used by `font-family` or the `font` shorthand is kept; a
  `@font-face` without a static family is a diagnostic, not a candidate.
- A custom property read by `var()` anywhere, including `@font-face` and
  `@keyframes` bodies, is kept; a declaration that shares its line with another
  declaration has no removal span.
- Global CSS and unparsed component bodies stay advisory.

`js-runtime` covers JavaScript and framework-driven styling usage:
`next/font` `variable` options define `--font-*` tokens, `classList.add` marks
`.theme-reveal` used, inline style object keys and `style.setProperty` define
`--reveal-*`, and `getPropertyValue("--js-read")` reads a token while
`getPropertyValue("--missing")` produces a broken-reference diagnostic.

`theme` covers Tailwind v4 `@theme inline` tokens and `@layer` rules. Tokens
consumed by generated utility classes (`bg-sidebar-primary`, `font-heading`)
or live rule references stay protected; an unreferenced theme token remains an
advisory finding in global CSS.
