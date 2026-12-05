---
name: Shrike landing page
description: Visual system for getshrike.dev — a precise, monochrome developer-tools landing page.
colors:
  primary: "#0A0A0A"
  ink: "#0A0A0A"
  paper: "#F7F5EF"
  surface-light: "#FCFCFC"
  text-light: "#252525"
  muted-light: "#787C85"
  header-surface-light: "rgba(252, 252, 252, 0.8)"
  surface-dark: "#090909"
  raised-dark: "#111111"
  terminal: "#0A0A0A"
  text-dark: "#F5F5F5"
  muted-dark: "#858585"
  header-surface-dark: "rgba(9, 9, 9, 0.95)"
  announcement: "#202020"
  terminal-text: "#C9C7C1"
  terminal-dim: "#85837D"
  terminal-muted: "#AAA8A2"
  terminal-bright: "#F7F5EF"
typography:
  hero-title:
    fontFamily: Overused Grotesk
    fontSize: 36px
    fontWeight: 400
    lineHeight: 1.1
    letterSpacing: -0.04em
  hero-title-sm:
    fontFamily: Overused Grotesk
    fontSize: 44px
    fontWeight: 400
    lineHeight: 1.1
    letterSpacing: -0.04em
  hero-title-md:
    fontFamily: Overused Grotesk
    fontSize: 52px
    fontWeight: 400
    lineHeight: 1.1
    letterSpacing: -0.04em
  hero-title-lg:
    fontFamily: Overused Grotesk
    fontSize: 56px
    fontWeight: 400
    lineHeight: 1.1
    letterSpacing: -0.04em
  hero-title-xl:
    fontFamily: Overused Grotesk
    fontSize: 60px
    fontWeight: 400
    lineHeight: 1.1
    letterSpacing: -0.04em
  body-lg:
    fontFamily: Overused Grotesk
    fontSize: 15px
    fontWeight: 400
    lineHeight: 1.6
  body-lg-sm:
    fontFamily: Overused Grotesk
    fontSize: 17px
    fontWeight: 400
    lineHeight: 1.6
  section-title:
    fontFamily: Overused Grotesk
    fontSize: 26px
    fontWeight: 400
    lineHeight: 1.375
    letterSpacing: -0.03em
  section-title-sm:
    fontFamily: Overused Grotesk
    fontSize: 28px
    fontWeight: 400
    lineHeight: 1.375
    letterSpacing: -0.03em
  section-title-lg:
    fontFamily: Overused Grotesk
    fontSize: 30px
    fontWeight: 400
    lineHeight: 1.375
    letterSpacing: -0.03em
  feature-body:
    fontFamily: Overused Grotesk
    fontSize: 18px
    fontWeight: 400
    lineHeight: 1.5
  feature-body-sm:
    fontFamily: Overused Grotesk
    fontSize: 20px
    fontWeight: 400
    lineHeight: 1.5
  feature-body-lg:
    fontFamily: Overused Grotesk
    fontSize: 24px
    fontWeight: 400
    lineHeight: 1.375
  rail-link:
    fontFamily: Overused Grotesk
    fontSize: 20px
    fontWeight: 400
    lineHeight: 1.375
    letterSpacing: -0.02em
  button:
    fontFamily: Overused Grotesk
    fontSize: 14px
    fontWeight: 500
  nav-link:
    fontFamily: Overused Grotesk
    fontSize: 14.5px
    fontWeight: 400
  footer-link:
    fontFamily: Overused Grotesk
    fontSize: 16px
    fontWeight: 450
    lineHeight: 24px
    letterSpacing: 0.24px
  cta-title:
    fontFamily: Overused Grotesk
    fontSize: 28px
    fontWeight: 400
    lineHeight: 1.15
    letterSpacing: -0.04em
  cta-title-sm:
    fontFamily: Overused Grotesk
    fontSize: 36px
    fontWeight: 400
    lineHeight: 1.15
    letterSpacing: -0.04em
  cta-title-lg:
    fontFamily: Overused Grotesk
    fontSize: 40px
    fontWeight: 400
    lineHeight: 1.15
    letterSpacing: -0.04em
  cta-title-xl:
    fontFamily: Overused Grotesk
    fontSize: 49px
    fontWeight: 400
    lineHeight: 1.15
    letterSpacing: -0.04em
  terminal-screen:
    fontFamily: GeistMono
    fontSize: 11px
    fontWeight: 400
    lineHeight: 1.5
  terminal-screen-sm:
    fontFamily: GeistMono
    fontSize: 13px
    fontWeight: 400
    lineHeight: 1.5
  terminal-screen-lg:
    fontFamily: GeistMono
    fontSize: 17px
    fontWeight: 400
    lineHeight: 1.5
  terminal-screen-xl:
    fontFamily: GeistMono
    fontSize: 24px
    fontWeight: 400
    lineHeight: 1.5
  terminal-chrome-label:
    fontFamily: Overused Grotesk
    fontSize: 11px
    fontWeight: 500
  terminal-chrome-label-lg:
    fontFamily: Overused Grotesk
    fontSize: 14px
    fontWeight: 500
  terminal-chrome-label-xl:
    fontFamily: Overused Grotesk
    fontSize: 16px
    fontWeight: 500
  terminal-chrome-tab:
    fontFamily: Overused Grotesk
    fontSize: 12px
    fontWeight: 500
  terminal-chrome-tab-lg:
    fontFamily: Overused Grotesk
    fontSize: 15px
    fontWeight: 500
  terminal-chrome-tab-xl:
    fontFamily: Overused Grotesk
    fontSize: 17px
    fontWeight: 500
  command:
    fontFamily: GeistMono
    fontSize: 13px
    fontWeight: 400
  command-cta:
    fontFamily: GeistMono
    fontSize: 11px
    fontWeight: 400
  tab:
    fontFamily: GeistMono
    fontSize: 11px
    fontWeight: 400
  tab-sm:
    fontFamily: GeistMono
    fontSize: 12px
    fontWeight: 400
rounded:
  sm: 4px
  md: 8px
  lg: 12px
  full: 9999px
spacing:
  unit: 8px
  page-max: 1400px
  footer-max: 1280px
  gutter-sm: 24px
  gutter-md: 32px
  gutter-lg: 48px
  section-y: 96px
  rail-gap: 8px
components:
  hero-copy:
    backgroundColor: "{colors.surface-light}"
    textColor: "{colors.text-light}"
    typography: "{typography.body-lg}"
  button-primary:
    backgroundColor: "{colors.ink}"
    textColor: "#FFFFFF"
    typography: "{typography.button}"
    rounded: 0px
    padding: 12px 16px
  button-outline:
    backgroundColor: "#FFFFFF"
    textColor: "{colors.ink}"
    typography: "{typography.button}"
    rounded: 0px
    padding: 12px 16px
  install-command:
    backgroundColor: "#FFFFFF"
    textColor: "{colors.text-light}"
    typography: "{typography.command}"
    rounded: 0px
    padding: 12px 16px
  terminal-frame:
    backgroundColor: "{colors.terminal}"
    textColor: "{colors.terminal-text}"
    typography: "{typography.terminal-screen}"
    rounded: "{rounded.md}" # square in the header Features menu
  terminal-dim:
    backgroundColor: "{colors.terminal}"
    textColor: "{colors.terminal-dim}"
    typography: "{typography.terminal-screen}"
  terminal-muted:
    backgroundColor: "{colors.terminal}"
    textColor: "{colors.terminal-muted}"
    typography: "{typography.terminal-screen}"
  terminal-bright:
    backgroundColor: "{colors.terminal}"
    textColor: "{colors.terminal-bright}"
    typography: "{typography.terminal-screen}"
  feature-section:
    backgroundColor: "{colors.surface-dark}"
    textColor: "{colors.text-dark}"
    typography: "{typography.feature-body}"
  orb-tile:
    backgroundColor: "{colors.raised-dark}"
    textColor: "{colors.muted-dark}"
    rounded: "{rounded.md}"
  feature-rail-link:
    backgroundColor: "{colors.surface-dark}"
    textColor: "{colors.muted-dark}"
    typography: "{typography.rail-link}"
  dead-code-label:
    backgroundColor: "{colors.surface-dark}"
    textColor: "{colors.muted-light}"
    typography: "{typography.rail-link}"
  header-light:
    backgroundColor: "{colors.header-surface-light}"
    textColor: "{colors.text-light}"
    typography: "{typography.nav-link}"
  header-dark:
    backgroundColor: "{colors.header-surface-dark}"
    textColor: "{colors.text-dark}"
    typography: "{typography.nav-link}"
  announcement:
    backgroundColor: "{colors.announcement}"
    textColor: "#FFFFFF"
    typography: "{typography.tab-sm}"
  cta-section:
    backgroundColor: "{colors.surface-dark}"
    textColor: "{colors.text-dark}"
    typography: "{typography.cta-title}"
  logo-paper:
    backgroundColor: "{colors.surface-dark}"
    textColor: "{colors.paper}"
  footer-link:
    backgroundColor: "{colors.surface-dark}"
    textColor: "#FFFFFF"
    typography: "{typography.footer-link}"
---

## Overview

Shrike's landing page is a monochrome developer-tools page built on contrast
rather than colour: warm near-white paper above, near-black ink below, one
hairline border, and no accent hue. The mark is two strokes with a measured
break; the page repeats that restraint — precise edges, large quiet type, and a
terminal that shows proof instead of marketing. It should feel calm, exact, and
slightly severe, never playful or decorative. Both surfaces carry the same
desaturated black-and-gray wave photograph as a backdrop; the UI sits in flat,
opaque plates on top of it.

The identity is ink and paper only. See `@public/brand/README.md#colour` for the
mark's geometry, clear space, and minimum sizes; never redraw or recolour it.

## Colors

Two modes share the same neutral scale. Light surfaces use `#FCFCFC`, ink text
at `#252525`, and muted `#787C85`; dark surfaces use `#090909`, near-white
`#F5F5F5`, and muted `#858585`. Borders are hairlines: `#D0D0D0` on paper,
`rgba(255,255,255,0.1)` on ink. The announcement strip is `#202020`.

The terminal is its own tonal system inside the dark mode: `#0A0A0A` surface,
`#C9C7C1` body text, `#85837D` dimmed prompts, `#AAA8A2` secondary, and
`#F7F5EF` for bright values and the cursor. Never introduce a status colour:
success is shown with type and a check glyph, not green.

## Typography

Overused Grotesk carries all prose and UI; Geist Mono is reserved for terminal
output, command strings, package-manager tabs, and the small FAQ numbers and
plus icons. The hero title runs 36px at mobile to 60px at `xl`, weight 400 with
`-0.04em` tracking; the second line is `#787C85`. Body copy is 15px/1.6,
stepping to 17px at `sm`.

Feature titles and the "What is Shrike" intro share 26/28/30px at 1.375 leading
and `-0.03em` tracking; feature body is 18/20/24px. The sticky
rail links and the "Under the hood" label are both Overused Grotesk at
20px/1.375/`-0.02em` in `#787C85` — they are the same type, not a small
uppercase mono label. Footer
text is 16px/24px at weight 450 with `0.24px` tracking, 15px on mobile.

**Geist Mono sizes are global.** `.terminal-screen` in
`@src/styles/global.css` owns the scale: 11px → 13px (`sm`) → 17px (`lg`) →
24px (`xl`), all at 1.5 leading. The install command is 13px → 14px; tabs are
11px → 12px. Chrome labels and tabs use Overused Grotesk at 11/13/14/16px and
12/14/15/17px. Do not add per-component `font-size` overrides to
`.terminal-screen`; the five previews must render at the same sizes as the hero.

## Layout & Spacing

A single 1400px container governs the hero, overview, and CTA, with 24px
horizontal padding at mobile, 32px at `sm`, and 48px at `lg`. The footer uses a
1280px two-column grid; the announcement uses 1800px. Hero copy is centred in a
768px column; the install widget caps at 672px.

The sticky feature rail takes 180px at `lg` with an 8px gap between links and a
96px sticky offset. Feature sections breathe at 64/80/96px vertical padding and
are separated by 1px hairlines. The CTA is a fixed-height banner: 440px mobile,
400px at `sm`, 494px at `lg`, with content bottom-aligned. The header is 56px
tall and sticks above the page; the announcement strip sits above it.

## Elevation & Depth

The design is flat: hierarchy comes from surface value and hairlines, not
shadows. One exception is the terminal panel, which uses
`0 24px 80px rgba(0,0,0,0.45)` to lift off its backdrop. The wave backdrops are
washed — `bg-black/20` behind the hero, feature previews, and the Features
preview stage, and `#090909/35` plus a bottom-up `#090909` gradient in the CTA —
so the artwork reads as texture rather than content.

## Shapes

Corners are sparse and consistent: 8px for terminal panels and orb tiles, 12px
at `sm` and above for the hero and preview frames, 9999px for the three chrome
dots. Buttons, install widgets, and input rows are square with a 1px border.
Terminal previews inside the header Features menu are square to match those
buttons; the hero and feature-page terminals keep their 8px/12px corners.
No drop shadows on cards, no pill-shaped buttons, no nested rounded boxes.

## Motion & Micro-interaction

Motion is quick, decelerating, and confined to state and entrance changes. The
hero reveals words with a 620ms blur-and-rise at 50ms stagger (35ms on mobile),
then the supporting blocks at 460–730ms delays. Feature sections reveal at
700ms with 80ms and 20ms staggers, moving only opacity, `filter`, and
`transform`. Hover and theme changes settle in 200–300ms; focus appears in
150ms. The terminal cursor blinks at 1.05s in steps. Nothing loops decoratively.

`prefers-reduced-motion` removes the hero and feature reveals and stops the
cursor blink; without scripting, all reveal content stays visible. Never
animate layout properties.

## Voice & Content Strategy

- **Tone:** precise, calm, and proof-oriented. No exclamation marks, hype, or
  conversational filler.
- **Capitalization:** sentence case everywhere. Navigation labels are title case
  only because they are proper menu names ("Features", "Read the quick
  start").
- **Terminology:** "dead code", "verified batches", "receipt", "build
  evidence". Commands are written as `npx getshrike …`, never "run the tool".
- **Action labels:** verb phrases naming the outcome — "Install Shrike", "Find
  the dead code", "Read the quick start".
- **Numbers:** feature indices are zero-padded (`01`–`05`); metrics show real
  values (`4.8%`, `1,284 removable lines`) rather than placeholders.

## Components

- **Header** — sticky, translucent, and theme-aware. It swaps CSS custom
  properties when a dark section crosses it, and swaps the ink wordmark for the
  `-paper` variant. Below `1000px` the hamburger opens a full-height panel under
  the bar with a dimmed backdrop, a `20px` link stack, and two full-width action
  buttons; the backdrop fades, the panel slides, and the links stagger in.
  Reduced motion removes the animation. Source: `@src/components/SiteHeader.astro`.
- **Features menu** — the header's Features trigger opens a theme-aware
  two-column plate on hover, pointer activation, or keyboard activation. The
  `680px` panel follows the react.doctor list layout: a `264px` item column,
  4px padding and gap, 59px items without indices, and a larger preview pane.
  Edges are square to match the header action buttons. The stage sits on the
  portrait wave crop under a `bg-black/20` wash. Every preview is a terminal
  that reuses the shared `TerminalFrame` chrome, tab row, and terminal-line
  styles, rendered square to match the menu's buttons. The highlight slides
  over 220ms, the previews cross-fade over 200ms, and the panel enters at 180ms
  opacity with a 500ms transform. Each item links to its feature page. On mobile
  the same features expand inside the menu and link to the same pages. Reduced
  motion removes the transitions. Source: `@src/components/FeaturesMenu.astro`.
- **Feature pages** — six prerendered pages at `/features/<slug>` reuse the
  header, announcement, CTA, and footer. Each opens with a left-aligned headline
  and intro, action buttons, and a wave-backed terminal sample from
  `FeatureSample.astro`. The body is a `220px` sticky "In this feature" rail
  beside unnumbered sections, a step list, command rows, and docs links;
  three related-feature cards close the content before the CTA. Edges stay flat
  and square except the shared terminal frame. Source:
  `@src/pages/features/[slug].astro`.
- **Agent setup button** — a square outlined button at the bottom-right of the
  hero install widget, opposite the package-manager tabs and matched to their
  height. It reads "Setup with agent", carries 14px ink-coloured icons for
  Claude Code, Codex, Cursor, and OpenCode, and copies a setup prompt with the
  same 1500ms check feedback as the install widget. Source:
  `@src/components/AgentSetupButton.astro`.
- **Install widget** — a bordered command row with a copy button that swaps to
  a check for 1500ms, plus npm/pnpm/bun/yarn (hero) or npx/npm (CTA) tabs. The
  hero tabs sit at the left of the row below the command, with the agent setup
  button at the right; on mobile the tabs are centred and the setup button
  stacks below them. One component serves both via a `variant` prop; its Geist
  Mono command is 13px in the hero and 11px in the CTA. Source:
  `@src/components/InstallWidget.astro`.
- **Terminal frame** — one component for the hero and five previews, with a
  chrome row, tab strip, and fading masks over scrolling output. Only padding,
  chrome height, dot size, and label sizes differ by variant; the monospace
  body inherits the global scale. Source: `@src/components/TerminalFrame.astro`.
- **Feature rail** — five links with a triangular active marker, sticky on
  desktop, hidden on mobile; links share the "Under the hood" label type.
- **Intro tiles** — three square tiles holding geometric silver orbs
  (square, circle, triangle) at 58% of the tile width, with a CSS fallback.
  They open the "What is Shrike" section; the detailed "How it works" section
  sits after the preview.
- **FAQ** — native `<details>` items; opening rotates the `+` 45° and animates
  height and opacity. Reduced motion falls back to the instant toggle.
- **CTA and footer** — a bottom-aligned dark banner followed flush by the dark
  footer; both use the paper logo on ink. Below `640px` the CTA swaps the wide
  crop for the portrait wave crop, so the phone banner is not a narrow centre
  slice of a 3000px image. The wide crop uses `object-cover`: below `1470px` at
  `lg` (`1190px` at `sm`) it is cropped to the banner height, and above that it
  is shown at full viewport width. The responsive `sizes` hint must follow that
  displayed width, not the banner height, or wide desktops stretch a small
  candidate and the wave looks soft.

## Do's and Don'ts

- Do keep the backdrops at their committed files and aspect ratios — 3000×1688
  terminal, 3000×1008 CTA, and the 1496×1688 portrait crop used by the phone
  CTA and the Features preview stage, all crops of one Pexels wave photograph
  under the Pexels License. Don't substitute or upscale artwork without updating
  this spec.
- Do keep all Geist Mono text on the global size scale. Don't add local
  `font-size` rules that make the previews smaller than the hero.
- Do keep rail links and "Dead code" labels identical at 20px Overused Grotesk.
  Don't reintroduce the uppercase mono rail label.
- Do use the supplied brand files — ink on light, `-paper` on dark. Don't
  retype the wordmark, change the 2:5 lean, or recolour an SVG with a filter.
- Do give decorative images `alt=""` and `aria-hidden="true"`, and every control
  a real destination and visible focus state.
- Do keep the page deterministic and static: no timestamps, random IDs, or
  host-specific paths in built HTML.
