import type { BrowserPage } from '../browser/workspaces/browser-workspace-types'
import type { PersistedOpenFile } from './workspace-session-state-types'

export type PureClientDesktopBrowserTabMeta = {
  readonly sessionProfileId?: string | null
  readonly sessionPartition?: string | null
}

/** Desktop-only state for a pure-client paired server that never lives on the server:
 *  local webview pages (browserRuntimeEnvironmentId === null) and unsaved editor drafts. */
export type PureClientDesktopOverlay = {
  readonly browserPagesByWorkspace?: Readonly<Record<string, readonly BrowserPage[]>>
  readonly browserTabMetaByWorkspace?: Readonly<Record<string, PureClientDesktopBrowserTabMeta>>
  readonly openFilesWithDrafts?: Readonly<Record<string, readonly PersistedOpenFile[]>>
}

/** Incremental per-window delta sent from a renderer to main's desktop overlay store. */
export type PureClientDesktopOverlayPatch = {
  readonly browserPagesSet?: Readonly<Record<string, readonly BrowserPage[]>>
  readonly browserPagesRemove?: readonly string[]
  readonly browserTabMetaSet?: Readonly<Record<string, PureClientDesktopBrowserTabMeta>>
  readonly browserTabMetaRemove?: readonly string[]
  readonly draftsSet?: Readonly<Record<string, PersistedOpenFile>>
  readonly draftsRemove?: readonly string[]
}

/** Stable per-tab key for an editor draft inside a pure-client desktop overlay patch. */
export function pureClientDraftTabKey(
  worktreeId: string,
  filePath: string,
  mode: 'edit' | 'diff' = 'edit'
): string {
  return mode === 'diff' ? `${worktreeId}\0${filePath}\0diff` : `${worktreeId}\0${filePath}`
}

/** Parse a pure-client draft tab key into its workspace, path, and writable view mode. */
export function parsePureClientDraftTabKey(tabKey: string): {
  readonly worktreeId: string
  readonly filePath: string
  readonly mode: 'edit' | 'diff'
} | null {
  const first = tabKey.indexOf('\0')
  if (first <= 0 || first >= tabKey.length - 1) {
    return null
  }
  const worktreeId = tabKey.slice(0, first)
  const rest = tabKey.slice(first + 1)
  const second = rest.indexOf('\0')
  if (second === -1) {
    return { worktreeId, filePath: rest, mode: 'edit' }
  }
  const filePath = rest.slice(0, second)
  const suffix = rest.slice(second + 1)
  if (!filePath || suffix !== 'diff') {
    return null
  }
  return { worktreeId, filePath, mode: 'diff' }
}
