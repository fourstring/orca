# Changelog

All notable changes to this custom build of Orca (`fourstring/orca`) are documented in this file.

## [1.4.214-custom.0.4.2] - 2026-12-09

### Bug Fixes

- **lsp**: Push an initial `workspace/didChangeConfiguration` notification with trust-sanitized, toolchain-resolved settings immediately after `initialized`, fixing hangs on hover and semantic highlighting with `basedpyright <= 1.38.1`, `pyright`, and other servers that gate workspace initialization on initial configuration sync.
- **lsp**: Filter multi-server `fanOutPoolRequests` against each session's static and dynamic server capabilities so unsupported methods (such as `textDocument/semanticTokens/full` or `textDocument/definition`) are no longer sent to companion servers like `ruff`.

## [1.4.214-custom.0.4.1] - 2026-12-08

### Bug Fixes

- **multi-window**: Scale freshly detached right-sidebar windows to a compact width based on the primary window's display work area and fit the sidebar edge-to-edge without black margins on initial detach.
- **multi-window**: Keep the detached right sidebar anchored on the right edge when no files are open—both after manually widening the window and after closing opened editor tabs—by restoring `data-right-sidebar-open`, removing solo non-sidebar clamping, and right-aligning the solo sidebar slot.
- **multi-window**: Preserve the bound workspace in auxiliary windows when closing the last open editor file (`closeFile`, `closeUnifiedTab`, `closeAllFiles`, and empty-workspace reaction) so File Explorer and the titlebar no longer drop to "Select a workspace to browse files".

## [1.4.214-custom.0.4.0] - 2026-12-08

### Features

- **multi-window**: Detach and re-dock the right sidebar (Editor, File Explorer, Source Control, Checks, and Plugin views) into standalone auxiliary windows with tab drag-out detachment, window-picker routing (`Move to New Window` / `Move to Existing Window`), and automatic re-docking.
- **multi-window**: Add independent per-window `Follow Primary` and `Pin Workspace` workspace binding modes across local, WSL, and remote SSH hosts, narrow detached-sidebar layout adaptation, and cold-restart window topology persistence.
- **multi-window**: Bridge cross-window actions including `Add Selection to Chat` into the primary agent composer, active-window file and diff opener routing, and cross-window dirty-buffer coordination during worktree deletion and re-docking.

### Improvements

- **lsp**: Coordinate multi-window LSP document lifecycles via per-renderer client leases across local sessions, remote `orcad` relays, and workspace trust transitions, and guard `WorkspaceEdit` refactoring against unsaved edits in other windows.
- **i18n**: Add full Simplified Chinese (`zh-CN`) localization coverage for all multi-window and detached sidebar controls, dialogs, and status badges.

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
