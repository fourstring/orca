# Changelog

All notable changes to this custom build of Orca (`fourstring/orca`) are documented in this file.

## [1.4.214-custom.0.6.0] - 2026-12-18

### Features

- **quick-chat**: Add selection-anchored Quick Chat (`快捷聊天`) across Monaco code editors, single-file and combined/Changes diff views (side-by-side and unified), Rich Markdown, Markdown Preview (standard and virtualized), and detached auxiliary windows, with gutter/inline badges, a per-file and per-section drawer, and a draggable floating conversation window.
- **quick-chat**: Persist anchored threads in SQLite with automatic Git, working-tree, and folder-workspace re-anchoring across edits, renames, and commits (plus manual re-anchoring, cross-worktree read-only handoff/branching, and local/WSL/SSH routing).
- **quick-chat**: Reuse Orca's native `AgentLaunchPicker` (including model, effort, and service-tier selection) when starting a Quick Chat thread, and display a collapsible, syntax-highlighted preview of the anchored selection by default in both draft and active thread views.

### Bug Fixes

- **lsp**: Enable semantic token highlighting across single-file and combined diff views via diff-snapshot shadow documents, hunk-mapped live workspace projection, and viewport-gated combined-diff activation.
- **hooks**: Guard WSL UNC workspace hook YAML probes when WSL is not installed on Windows so background hook resolution no longer triggers spurious WSL console popups.

## [1.4.214-custom.0.5.2] - 2026-12-16

### Bug Fixes

- **editor**: Replace Monaco's built-in Python Monarch tokenizer with VS Code's MagicPython TextMate grammar (`shiki/langs/python.mjs` via the shared Oniguruma engine) and map its scopes to Orca/Monaco theme tokens, fixing syntax desynchronization after multiline triple-quoted f-strings where subsequent keywords and operators fell back to stuck string coloring under BasedPyright semantic highlighting.
- **editor**: Remove the redundant Monarch override in `MonacoCodeExcerpt` so Python notebook cells and PR code excerpts share the registered TextMate tokenizer instead of clobbering it back to Monarch.

## [1.4.214-custom.0.5.1] - 2026-12-11

### Features

- **remote-servers**: Add a batch manual upgrade button (`Update servers` / `批量升级`) and dialog in **Settings → Remote Orca servers** for SSH-managed `orcad` hosts, allowing multi-select upgrades across servers whose automatic updates deferred due to open CLI/agent terminal tabs.
- **remote-servers**: Confirm running daemon terminals once across all selected hosts so `orcad` restarts while preserving active terminal sessions and reconnecting panes, with bounded concurrency, live per-host progress, row status sync, and safety blocks for in-process terminals, uncounted terminal censuses, recovery/migration states, and newer host versions.

## [1.4.214-custom.0.5.0] - 2026-12-11

### Features

- **terminal**: Subscribe to xterm.js `onBinary` across main terminal panes and standalone terminals (`PlainSshTerminalView`, `AgentTerminalPreview`) to support legacy X10/VT200 default-encoding mouse reporting (`\x1b[M<cb><cx><cy>`) in CLI/TUI apps such as `htop`.
- **terminal**: Thread raw 8-bit `latin1` binary input end-to-end across local PTYs, daemon sessions (negotiated via control-hello `binaryInput` without colliding with upstream protocol numbers), Rust PTY hosts, and remote `orcad` multiplexed streams (`BinaryInput` opcode), delivering high-coordinate octets (`96..223`) verbatim on POSIX hosts while safely dropping unrepresentable high-byte reports on Windows ConPTY, older daemons/remotes, and legacy relays without UTF-8 corruption, leaked keystrokes, or false pane recovery.
- **editor**: Support inline line and range review comments directly in regular Monaco code editors alongside diff editors, reusing the unified review-notes store, decorators, and jump-to-comment navigation.
- **editor**: Synchronize `diffComments` live across primary and detached auxiliary windows via window-bus broadcasts and support batch-sending review notes (`Send` / `Add to chat`) from detached windows to running agents across workspaces or to a newly launched primary agent tab.
- **multi-window**: Move open editor tabs (`edit`, `markdown-preview`, and single-file `diff`) between the main window and detached right-sidebar windows via the tab context menu, guarded by physical-file transfer locks, autosave quiesce holds, buffer flushes, redock/close race guards, and SSH/WSL/folder workspace routing.
- **multi-window**: Add a top-level `Add to current chat` quick action directly above `Add to chat` in Native Chat and CLI terminal selection context menus.

### Bug Fixes

- **terminal**: Strip VT200 `CSI M` 3-byte mouse payloads during shell-command inference so mouse reports do not pollute pending command buffers.
- **multi-window**: Route transferred editor tabs strictly by provenance, explicit `runtimeEnvironmentId`, or workspace owner instead of falling back to global `activeRuntimeEnvironmentId`, preventing cross-host misrouting when switching active servers.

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
