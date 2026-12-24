# Changelog

All notable changes to this custom build of Orca (`fourstring/orca`) are documented in this file.

## [1.4.314-custom.0.9.2] - 2026-12-24

### Bug Fixes

- **Remote Multi-Window File Open** — Fix a startup host-catalog fence race where concurrent `fetchReposForAllHosts` and `fetchRuntimeEnvironmentRepos` (and `project-groups` / `folder-workspaces` refreshes) on paired remote servers could drop `onHostLoaded` and mark `startupWorktreeRefreshCompleted` before remote `worktree.detectedList` returned, causing "Open in New Window" on remote Git repos to fail immediately with an "unconfirmed" warning.
- **Remote Discovery & Window Focus** — Extend startup workspace discovery and targeted kickstart to remote Folder-kind repos and Folder Workspaces (including local-twin host disambiguation), classify transient cold-start owner-not-ready load errors as retryable loading states, unthrottle hidden newly created windows during explicit navigation, and raise/focus newly opened target windows to the foreground on Windows, Linux, and macOS.

## [1.4.314-custom.0.9.1] - 2026-12-24

### Features

- **File Explorer** — Right-click a file in the File Explorer tree or combined search results to open it directly in an existing workspace window or a new window (including line-and-column reveal for text search matches, conflict prompts when the file is already open elsewhere, and deferred symlink checks).

### Improvements

- **Localization** — Complete desktop and mobile translations across all 10 non-English locales (`de`, `es`, `fr`, `ja`, `ko`, `pt`, `ru`, `tr`, `zh`, `zh-Hant`) for the `0.9.x` multi-window, review notes, editor draft, and remote-server update features, and register the previously omitted explicit-open refusal keys in `en.json`.

## [1.4.314-custom.0.9.0] - 2026-12-24

### Features

- **File links** — Open files from Chat or the terminal in a specific window or a new one. When another window already has the file, choose whether to reveal it there or move it with its unsaved edits and related diff.
- **Review Notes** — Send individual notes or batches to an existing Chat or terminal pane in another window. Window and pane labels distinguish targets with the same name.
- **Workers** — New workers open beside the coordinator that started them, including when another window has focus.

### Bug Fixes

- **Editor** — Keep promoted preview tabs open when opening the next file. Preserve unsaved edits when moving a group or returning the last tab to the main window.
- **Reading position** — Restore the current section and offset when moving a Combined Diff. Keep each view’s display preference independent and respect navigation made while a view is loading.
- **Delivery** — Prevent duplicate sends when two windows submit overlapping notes. Keep newer edits after an earlier delivery completes, and retain notes when delivery is uncertain.
- **Language services** — Keep live document subscriptions across window changes and restore editor features after a language server reconnects.

### Upgrade Notes

- Update both the desktop and paired Orca Server to use atomic moves that combine duplicate editor views. If the server lacks this capability, Orca refuses those moves before closing any views.

## [1.4.314-custom.0.8.0] - 2026-12-22

### Features

- **projects**: Support browsing and scanning directories directly on paired remote (`orcad`) hosts when adding Git repositories or plain folders in **Project Settings → Repositories & folders** (enabling single-repo remote projects to be converted into multi-repo projects from disk):
  - Add shared `probeProjectMemberPath` helper and owner-only `project.probeMemberPath` RPC (preserving WSL Windows-drive Git guards while allowing plain folders, with automatic fallback to `files.browseServerDir` against older remote servers).
  - Route remote nested-repo folder scanning through `projectGroup.scanNested`, add `RemoteProjectMemberPickerDialog` and `ProjectMembersAddMenu`, and scope duplicate-path checks and `defaultMemberForRepo` `sourceHostId` to the project's host.

### Bug Fixes

- **files**: Fix remote multi-repo workspaces only displaying the first (anchor) sub-repository in the right-sidebar File Explorer instead of the full Task Folder containing all sibling checkouts:
  - Negotiate the bilateral `files.task-folder-root.v1` capability between desktop/web clients and remote servers (safely falling back to `worktree.path` when either side is older).
  - Route both unary and streaming (`files.watch`) workspace file RPCs against `taskFolderRoot` for capable clients while preserving existing `mobile.task-folders.v1` behavior.
  - Add a reactive `useWorkspaceFileRoot` hook (`useSyncExternalStore`) and align File Explorer, Quick Open, chat `@` mentions, tab creation, split-pane landing, editor loading/saves/reloads/watchers/navigation, Markdown preview links, untitled files, and Source Control file opens across sibling checkouts.
  - _Note_: Requires updating both the desktop client and the remote host's Orca Server so both peers negotiate `files.task-folder-root.v1`.

## [1.4.314-custom.0.7.1] - 2026-12-20

### Bug Fixes

- **acp & native-chat**: Fix ACP agents requiring runtime fork-capability discovery (such as Antigravity) getting stuck with a disabled gray Fork button (`Checking whether this chat can fork…`) when cold-opening existing resting chats:
  - Persist observed ACP `forkSupport` (`supported` / `unsupported`) alongside `fastModeSupport` in `agent-model-catalog.db` across all ACP discovery probes (`session`, `initialize`, and `command` fallback) and live ACP sessions without bumping the catalog schema version, and resolve cold resting options from persisted catalog support with live-startup fallthrough and CLI-upgrade invalidation.
  - Derive `requiresForkSupportDiscovery` generically from agent capability declarations so legacy catalog rows lacking `forkSupport` automatically run one on-demand discovery probe when opening a visible chat (still serving cached models immediately and respecting `listsOnDemand` on startup) without looping if unobserved.
  - Auto-refresh open chats across native chat, Quick Chat, remote `orcad` hosts, and mobile when catalog discovery lands (`structured-agent-session-options-read-owner` + `onListingLanded`) or when out-of-band ACP observations (`/commands` scan, another tab's turn, schema downgrade to `forkScope: 'tip'`, or CLI upgrade) broadcast report-only `optionStamp` updates via `onAcpForkSupportChanged`.

## [1.4.314-custom.0.7.0] - 2026-12-20

### Features

- **upstream**: Catch up custom fork base from upstream Orca `v1.4.214` to `v1.4.314` (6,068 upstream commits, including native multi-window with full renderer parity and ownership claims, main-owned layout, chunked store, zero-daemon tree-sitter code navigation, `@pierre/highlights` syntax highlighting, daemon protocol v75, detached `pty-host` v2, and Bun Canary AOT).
- **multi-window**: Replace custom detached-sidebar multi-window infrastructure with upstream Orca's native multi-window architecture while preserving per-WebContents LSP client lease isolation and Quick Chat across all full-trust windows.
- **quick-chat**: Re-integrate selection-anchored Quick Chat (`快捷聊天`) cleanly onto `v1.4.314` (decoupled from dropped custom multi-window code, adapted to BOM-preserving Monaco/diff editors, chunked store selectors, lazy `inlineChat.*` RPC with `teammate-method-classes` classification, and `orcad` CJS bundling).
- **lsp**: Re-integrate full Editor & Diff LSP + semantic highlighting + multi-client leases alongside upstream's zero-daemon tree-sitter code navigation (yielding tree-sitter providers when live LSP covers a capability and chaining cross-file editor openers) and `@pierre/highlights` overlays.
- **antigravity**: Re-integrate mid-conversation Antigravity checkpoint forks & ACP tip fork onto `v1.4.314`'s isolated per-chat Antigravity session/copy slots and lazy `foreign-sqlite-readers` lanes.
- **terminal**: Re-integrate xterm.js `onBinary` / VT200 8-bit `latin1` mouse reporting onto daemon protocol v75, shared MessagePort PTY transport, and window-ownership held input segments; preserve `Add to current chat` quick action in Native Chat and Terminal context menus.
- **editor**: Preserve inline code editor line review comments in regular Monaco editors alongside diff editors.
- **remote-servers & updater**: Re-integrate 2D composite versioning, GitHub release mirror support, in-app GitHub Release changelogs, Windows/Linux custom release CI, and Settings batch manual `orcad` upgrades cleanly coordinated with `v1.4.314`'s Update Dialog SSH updates and Windows signing-bridge hops.

### Bug Fixes

- **quick-chat**: Match `appStoreActions` proxy wrapper function identities via `action-unwrap` for renderer queue and shared-load coordination, prevent stale `liveState` regressions across in-flight inline-chat updates, and guard close/invalidation races with live-state epochs so slow metadata reads do not re-seed stale `working` status.
- **lsp & editor**: Gate stale-version LSP save notifications, restore server-side dirty document leases when replaying unsaved buffers after LSP reconnects, harden save receipts (avoiding duplicate unhandled rejections on explicit save failure) and external definition navigation across mixed-version and diff editor sessions, and make `Add to chat` and `NotesSendMenu` submenus scrollable.
- **wsl**: Preserve and extend Windows 11 24H2 WSL-absent UNC path guards (`\\wsl$`, `\\wsl.localhost`, `\\?\UNC\wsl*`) across sync/async workspace hook reads, Settings hook inspection, Git directory resolution, and diff input stamps so hosts without WSL never trigger spurious Windows "Install WSL" popups.
- **daemon**: Update `suspended-emulator-checkpoint.test.ts` OSC 7 URI to `file://localhost/workspace/repo` to match `v1.4.314`'s tightened Windows UNC authority checks.

### Upgrade & Downgrade Safety

- **guide**: Add end-user Chinese upgrade, downgrade, and re-upgrade guide in [docs/UPGRADE_0.6_TO_0.7_ZH.md](docs/UPGRADE_0.6_TO_0.7_ZH.md).
- **persistence**: Perform a one-shot import of legacy `0.6.0` detached `auxiliaryEditorDecksBySlot` tabs and dirty drafts on upgrade, rescue dirty drafts from purged workspaces before hydration, write SHA-256-verified recovery exports under `recovered-auxiliary-drafts/` (fencing normal SQLite startup profile writes until verified, with legacy JSON-to-SQLite conversion handing pending exports to the live store's fenced queue), and maintain bidirectional `0.6.0` ↔ `0.7.0` background-session sync with baseline divergence reconciliation.
- **antigravity**: Archive unchanged canonical Antigravity sessions under `pre-slot-migration-backup/<conversationId>/` during isolated slot promotion, record per-slot `.orca-slot-origin.json` manifests, and provide the staged SQLite-validated exporter `config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs` (`--dry-run` / `--force`) with pre-retirement rollback and forward-completable post-publish retirement recovery (`canonical-published-retiring`), identical-copy handoff and non-destructive slot retirement, shared dry-run/execution blocking of incomplete fork slots, and idempotent re-upgrade staging and handoff reconciliation (with best-effort quarantine of diverged states instead of overwriting).
- **remote-servers & mobile**: Gate active and uncounted native chats before terminal-only deferrals across SSH-managed and eligible supervised standalone Linux server updates, align standalone restart-impact inspection and admission rechecks so desktop and mobile update flows forward confirmed active chat IDs while requiring unconfirmable background or inline-chat sessions to be stopped first, and harden two-root (primary + relay) live-daemon inventory checks and fail-closed version GC.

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
