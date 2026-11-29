# Shrike VS Code extension

A thin client over `shrike lsp`. The server owns no analysis: it runs
`shrike scan --cleanup --json` and publishes the resulting candidates.

## Build

```bash
cd editors/vscode
npm install
npm run compile
```

Package with `vsce package` after compiling. The extension is intentionally
outside the pnpm workspace so the main repository gates do not install the
VS Code host.

## Behavior

- Diagnostics come from cleanup candidates with proven, strong, or probable
  confidence. Blocked candidates are still shown, but the removal action is
  hidden.
- Hover shows the candidate evidence, gaps, and `shrike explain` hint.
- Code actions offer `Shrike: explain` and `Shrike: remove with verification`.
  The removal action opens a terminal and never edits the buffer itself.
- `shrike.cliPath` selects the executable. Set it to an absolute path when the
  CLI is not on `PATH`.
