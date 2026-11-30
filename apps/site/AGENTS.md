# AGENTS.md

The landing page is a prerendered Astro 7 / Tailwind CSS 4 site in `apps/site`,
deployed as `getshrike-site` for `getshrike.dev` and `www.getshrike.dev`. This is
the short entry point; [`README.md`](README.md) holds the detail.

Every UI change follows [`DESIGN.md`](DESIGN.md) — colour, type, spacing, motion,
and component rules. Brand-mark geometry is in
[`public/brand/README.md`](public/brand/README.md).

## Non-negotiables

- Static output only: no runtime env, server code, or host data; deterministic HTML (no timestamps, random IDs, or absolute host paths).
- Import the version from the root [`package.json`](../../package.json); never hardcode it.
- Copy the supplied brand files; never redraw, retype, or recolour the mark. Use the `-paper` and `-inverted` variants.
- Docs links → `https://docs.getshrike.dev`; the Website link in `apps/docs/docs.json` → `https://getshrike.dev`. Navigation opens in tab; outgoing actions use `target="_blank" rel="noopener noreferrer"`.
- Site origin and tagline live in `src/consts.ts`. Shared components use a `variant` prop, declare `interface Props`, and destructure `Astro.props`.
- Terminal playback lives in `src/scripts/`; preserve commands, timings, and cancellation exactly.
- Decorative images use `alt=""` and `aria-hidden="true"`; every control has a real destination and a visible focus state.
- Never hand-edit `dist/`, `.astro/`, or `.wrangler/`; regenerate with the build.
- Repo rules apply: no commits to `main`, one concern per branch, Conventional Commit titles, gate output in the PR.

## Setup and verification

From the repo root with pnpm 12.18.0:

```bash
pnpm install --frozen-lockfile
pnpm --filter @shrike/site dev        # http://localhost:4321
pnpm --filter @shrike/site typecheck
pnpm --filter @shrike/site lint
pnpm --filter @shrike/site build
node scripts/check-links.mjs
```

Astro runs `dev` as a daemon: `pnpm --filter @shrike/site exec astro dev stop`.
Docs config or copied brand assets also need `mint validate --format json` and
`mint broken-links` in `apps/docs`. Gates:
[`.github/workflows/site-docs.yml`](../../.github/workflows/site-docs.yml).

## Read next

| Task | Doc |
| --- | --- |
| Visual rules | [`DESIGN.md`](DESIGN.md) |
| Structure and deployment | [`README.md`](README.md) |
| Brand assets | [`public/brand/README.md`](public/brand/README.md) |
| Repo rules and TypeScript | [`../../AGENTS.md`](../../AGENTS.md), [`../../docs/code-patterns.md`](../../docs/code-patterns.md) |
| Commits, PRs, setup | [`../../docs/contributing.md`](../../docs/contributing.md), [`../../docs/development.md`](../../docs/development.md) |
