<h1 align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/brand/shrike-logo-paper.svg">
    <source media="(prefers-color-scheme: light)" srcset="public/brand/shrike-logo.svg">
    <img src="public/brand/shrike-logo.svg" alt="Shrike" width="440">
  </picture>
</h1>

<p align="center">
  <strong>The landing page for Shrike.</strong><br>
  A prerendered Astro 7 and Tailwind CSS 4 site deployed to Cloudflare Workers.
</p>

<p align="center">
  <a href="https://getshrike.dev">Website</a> ·
  <a href="#quick-start">Quick start</a> ·
  <a href="#deployment">Deployment</a> ·
  <a href="#structure">Structure</a> ·
  <a href="#design">Design</a> ·
  <a href="#documentation">Docs</a>
</p>

## What this app is

`getshrike.dev` is a fully prerendered marketing site: no runtime environment,
no server code, no host-specific data. It is deployed as the `getshrike-site`
Workers static assets Worker for `getshrike.dev` and `www.getshrike.dev`.

Consumer documentation lives in [`../docs`](../docs) (Mintlify); the contributor
manual lives in the root [`docs/`](../../docs) tree. Agent orientation for this
app is in [`AGENTS.md`](AGENTS.md), and the visual system is in
[`DESIGN.md`](DESIGN.md).

## Quick start

Requires Node.js 22+ and pnpm 12.18.0. From the repository root:

```bash
pnpm install --frozen-lockfile
pnpm --filter @shrike/site dev        # http://localhost:4321
pnpm --filter @shrike/site typecheck
pnpm --filter @shrike/site lint
pnpm --filter @shrike/site build
```

The same scripts run from this directory as `pnpm dev`, `pnpm typecheck`, and so
on. Astro manages `dev` as a daemon; stop it with
`pnpm --filter @shrike/site exec astro dev stop`.

## Deployment

Production deploys run in Cloudflare Workers Builds when a push to `main`
changes the site or its build inputs:

```text
build command:      pnpm install --frozen-lockfile && pnpm --filter @shrike/site build
deploy command:     pnpm --filter @shrike/site run deploy
root directory:     /
build output:       apps/site/dist
```

Workers Builds watches `apps/site/*`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`,
and `package.json`. Changes elsewhere — docs or other packages — do not trigger
a site deploy; Cloudflare still builds on empty pushes and very large pushes
(3,000+ files or 20+ commits).

Cloudflare fetches the committed source, builds it, and publishes the output;
there is no local upload in the normal path. `wrangler.jsonc` defines the Worker
name, asset directory, and both custom domains. Cloudflare creates their DNS and
TLS records, so pre-existing A/AAAA/CNAME records must be removed first. To
deploy a local build, run the build above, then
`pnpm --filter @shrike/site run deploy`. Build output and generated files live in
ignored `dist/`, `.astro/`, and `.wrangler/` directories.

### Canonical host and HTTPS

`getshrike.dev` is canonical. The zone keeps both hostnames attached to the
Worker and uses a Single Redirect rule in the `http_request_dynamic_redirect`
phase to send every `www.getshrike.dev` request to the same path and query on
`https://getshrike.dev` with a 301. Always Use HTTPS and HSTS
(`max-age=31536000; includeSubDomains`) handle the rest.

## Structure

```text
src/
  pages/index.astro        landing page
  pages/features/[slug].astro six feature pages linked from the header menu
  pages/blog/index.astro   research and engineering articles
  pages/blog/[slug].astro  statically generated article pages
  pages/privacy.astro      privacy policy
  pages/changelog.astro    release history from the root CHANGELOG.md
  pages/llms.txt.ts        AI-facing site summary
  pages/robots.txt.ts      crawler rules and sitemap link
  content.config.ts        build-time changelog and blog collections
  content/blog/             Markdown blog posts
  layouts/BaseLayout.astro document shell, fonts, metadata
  components/              announcement bar, header, hero, agent setup, features, CTA, footer
  scripts/                 component behavior, terminal playback, shared mechanics
  consts.ts                site origin and tagline
  assets/images/           terminal and CTA backdrops
  styles/global.css        Tailwind entry, fonts, hero, terminal styles
public/
  brand/                   Shrike brand assets (see public/brand/README.md)
  agents/                  third-party agent marks (see public/agents/README.md)
  fonts/                   Overused Grotesk and Geist Mono
  patterns/                hero background pattern
```

## Conventions

- `src/consts.ts` owns the site origin, tagline, docs URL, GitHub URL, and agent
  setup skill URL; import them rather than spelling them out again.
- Component frontmatter declares `interface Props` and destructures
  `Astro.props` when the component takes props. Shared components take a
  `variant` prop; changing them changes every instance.
- Behavior lives in `src/scripts/`. Each component has one short `<script>` that
  imports and calls an `init` function, so components with no props only hold
  markup and styles.
- Terminal playback lives in `src/scripts/hero-terminal.ts` and
  `src/scripts/feature-scroll.ts`, with shared mechanics in
  `terminal-shared.ts` and commands in `terminal-commands.ts`. Refactors must
  preserve the schedule exactly. Install commands and the copy feedback delay
  are shared there too.
- Generated output is never hand-edited; regenerate with the build. The version
  in the announcement bar and structured data is imported from the root
  [`package.json`](../../package.json).
- Navigation links open in the current tab; outgoing actions use
  `target="_blank" rel="noopener noreferrer"`. Interactive controls need a
  visible focus state.

The full rule list is in [`AGENTS.md`](AGENTS.md).

## How the page is built

- The terminals are live DOM driven by the Web Animations API, not images. A
  scripted five-command session types into a scrolling output, starts on
  intersection, and falls back to a static report under `prefers-reduced-motion`.
- The landing page runs Hero → `ShrikeOverview` → `HowItWorks` → CTA.
  `ShrikeOverview` owns the `data-feature-scroll` root and playback script; its
  children `ShrikeIntro` ("What is Shrike", three orbs) and `FeaturePreview`
  (five terminal sections with a sticky rail) are presentational. The older names
  `FeatureScroll`, `DeadCodeGuide`, and `HowItWorksOrb` are gone.
- The three intro tiles use WebGL2 fluid simulations to stir silver gradient
  textures; they initialise one per frame, pause off-screen, and keep a CSS
  gradient fallback. Markup in `src/components/IntroOrb.astro`, engine in
  `src/scripts/how-orb/`.
- The sticky header swaps its palette and logo when a section declaring
  `data-header-surface="dark"` reaches its bottom edge; the feature rail follows
  the visible section's theme.
- Both backdrops are crops of Steve A Johnson's
  [black-and-gray wave artwork](https://www.pexels.com/photo/elegant-abstract-black-and-gray-wave-design-art-29708304/)
  under the [Pexels License](https://www.pexels.com/license/), desaturated and
  layered with fine monochrome grain.

## Design

[`DESIGN.md`](DESIGN.md) is the visual spec: colour roles, type scale, spacing,
elevation, motion, component rules, and the guardrails that keep the backdrops
and Geist Mono sizes from drifting. Its values are copied from the code here;
update it in the same PR as any visual change. Brand-mark geometry and the file
inventory are in [`public/brand/README.md`](public/brand/README.md).

## Documentation

| If you are… | Read |
| --- | --- |
| setting up the repo or looking for a command | [`docs/development.md`](../../docs/development.md) |
| changing the landing page | [`AGENTS.md`](AGENTS.md) |
| changing how the page looks | [`DESIGN.md`](DESIGN.md) |
| using the Mintlify docs app | [`../docs`](../docs) |
| writing code that matches repo conventions | [`docs/code-patterns.md`](../../docs/code-patterns.md) |
| opening or reviewing a PR | [`docs/contributing.md`](../../docs/contributing.md) |

The full contributor manual starts at [`docs/README.md`](../../docs/README.md).
The authoritative site gate list is in
[`.github/workflows/site-docs.yml`](../../.github/workflows/site-docs.yml).

## Contributing

One concern per branch, Conventional Commit titles, and command output recorded
in the PR. See [`docs/contributing.md`](../../docs/contributing.md) for the full
guide and [`AGENTS.md`](AGENTS.md) for site-specific rules.

## License

Apache-2.0. See [`LICENSE`](../../LICENSE). The site's brand assets are covered by the
same license; Overused Grotesk is SIL OFL 1.1, with its license at
`public/fonts/OverusedGrotesk-OFL.txt`.
