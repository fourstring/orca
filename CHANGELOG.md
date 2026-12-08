# Changelog

All notable changes to this custom build of Orca (`fourstring/orca`) are documented in this file.

## [1.4.214-custom.0.3.0] - 2026-12-08

### Features

- **editor**: Enable full LSP semantic highlighting synced with Orca themes (Dark+, Light+, High Contrast, and Match Terminal), preserving lexical colors for unknown semantic tokens and supporting unordered modifier sets and `workspace/semanticTokens/refresh`.
- **updater**: Display custom GitHub Release changelogs directly in the in-app update popup, supporting both direct GitHub access and custom GitHub release mirrors.
- **release**: Automatically attach changelogs to GitHub Releases from `CHANGELOG.md`, merged PR notes, or categorized git commits alongside full compare links.

## [1.4.214-custom.0.2.2] - 2026-12-08

### Bug Fixes

- **lsp**: Inherit the user's login-shell environment when spawning language servers and preserve external `PYTHONPATH` / `PYTHONUSERBASE` outside workspace trust boundaries.

## [1.4.214-custom.0.2.1] - 2026-12-08

### Bug Fixes

- **lsp**: Align workspace trust evaluation with default pre-trust semantics so trusted workspaces activate full LSP mode automatically.

## [1.4.214-custom.0.2.0] - 2026-12-08

### Features

- **updater**: Support custom GitHub release mirror prefix for desktop and `orcad` remote daemon updates.

## [1.4.214-custom.0.1.0] - 2026-12-07

### Features

- **versioning**: Add `<upstream>-custom.<project>` 2D composite versioning and an incomparable version decision prompt during updates.
- **release**: Bundle `orcad-template` and publish Linux `orca-server` standalone artifacts alongside Windows and Linux desktop installers.

### Bug Fixes

- **lsp**: Restore remote host LSP status indicator and align cross-host session matching.
