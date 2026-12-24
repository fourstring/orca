import {
  LOCAL_EXECUTION_HOST_ID,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'
import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import {
  getExecutionHostIdFromWorktreeHostIdentity,
  getWorktreeIdFromHostIdentity
} from '../../../shared/worktree/host-qualified-identity'
import type { RemoteServerLayoutCache } from './remote-server-layout-cache'
import type { RemoteServerUpstreamSession } from './remote-server-upstream-session'
import { fileBaseName } from '../files/file-paths'
import type {
  PublishedTab,
  PublishedWorkspaceLayout
} from '../../../shared/workspace-layout/published-layout/workspace-layout-published'
import {
  editorFileKey,
  editorTabFile
} from '../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import type { PureClientDesktopOverlay } from '../../../shared/workspace-session/pure-client-desktop-overlay'
import { peekBrowserClientHostId } from '../../browser/client-hosts/lifecycle/browser-client-host-id'
import type { WorkspaceTabOverviewEntry } from '../window-ownership/window-hidden-tabs-overview'
import {
  isHiddenDesktopOnlyOverviewTab,
  remoteOverviewBrowserTitle
} from './remote-server-overlay-drafts'

function publishedTabLabel(tab: PublishedTab, layout: PublishedWorkspaceLayout): string {
  const custom = tab.customTitle?.trim()
  if (custom) {
    return custom
  }
  if (tab.kind === 'terminal') {
    const liveTitle = tab.terminal?.panes.find((pane) => pane.liveTitle?.trim())?.liveTitle?.trim()
    return (
      tab.quickCommandLabel?.trim() ||
      tab.generatedTitle?.trim() ||
      liveTitle ||
      tab.terminal?.defaultTitle?.trim() ||
      'Terminal'
    )
  }
  if (tab.kind === 'browser') {
    return layout.browserTabs.find((entry) => entry.id === tab.entityId)?.label?.trim() || 'Browser'
  }
  if (tab.kind === 'agent-session' || tab.kind === 'simulator') {
    return tab.kind === 'agent-session' ? 'Chat' : 'Mobile Emulator'
  }
  const file = tab.editorView?.file ?? editorTabFile(layout, tab.entityId)
  const path = file?.relativePath || file?.filePath
  return path ? fileBaseName(path) : tab.kind === 'git-graph' ? 'Git Graph' : 'Editor'
}

export function remoteTabLabel(
  cache: RemoteServerLayoutCache,
  workspaceKey: string,
  desktopTabId: string
): string | null {
  const translated = cache.desktopLayout(workspaceKey)
  const tab = translated?.published.tabs.find((entry) => entry.id === desktopTabId)
  return translated && tab ? publishedTabLabel(tab, translated.published) : null
}

/** Build Cmd+J cross-window overview entries directly from desktop main's in-memory remote layout cache. */
export function buildRemoteWorkspaceTabOverview(
  ws: WorkspaceIdentity,
  cache: RemoteServerLayoutCache,
  desktopOverlay?: PureClientDesktopOverlay | null,
  ownHostClientId?: string | null
): WorkspaceTabOverviewEntry[] {
  const workspaceKey = getWorktreeIdFromHostIdentity(ws)
  const translated = cache.desktopLayout(workspaceKey)
  if (!translated) {
    return []
  }
  const { published } = translated
  const hostId: ExecutionHostId =
    getExecutionHostIdFromWorktreeHostIdentity(ws) ?? LOCAL_EXECUTION_HOST_ID
  const overlayDirtyPaths = new Set(
    (desktopOverlay?.openFilesWithDrafts?.[workspaceKey] ?? [])
      .filter((entry) => entry.dirtyDraftContent !== undefined)
      .map((entry) => entry.filePath)
  )
  const tabsById = new Map(published.tabs.map((tab) => [tab.id, tab]))
  const out: WorkspaceTabOverviewEntry[] = []
  for (const group of published.groups) {
    for (const tabId of group.tabIds) {
      const tab = tabsById.get(tabId)
      if (!tab) {
        continue
      }
      const file = tab.editorView?.file ?? editorTabFile(published, tab.entityId)
      const browserTab =
        tab.kind === 'browser'
          ? published.browserTabs.find((entry) => entry.id === tab.entityId)
          : undefined
      if (isHiddenDesktopOnlyOverviewTab(published, browserTab, desktopOverlay, ownHostClientId)) {
        continue
      }
      let isDirty: boolean | undefined
      if (
        tab.kind === 'editor' ||
        (tab.editorView?.view.mode === 'diff' && tab.editorView.view.diffSource === 'unstaged')
      ) {
        if (tab.editorView?.view.mode === 'markdown-preview') {
          isDirty = false
        } else if (file?.filePath) {
          const hasDraft =
            overlayDirtyPaths.has(file.filePath) ||
            published.editorDrafts?.[editorFileKey(file)]?.dirtyDraftContent !== undefined ||
            published.editorDrafts?.[editorFileKey({ filePath: file.filePath })]
              ?.dirtyDraftContent !== undefined
          isDirty = hasDraft ? true : desktopOverlay !== undefined ? false : undefined
        }
      }
      out.push({
        hostId,
        workspaceKey,
        tabId: tab.id,
        entityId: tab.entityId,
        groupId: group.id,
        contentType: tab.kind,
        title: remoteOverviewBrowserTitle(
          tab,
          browserTab,
          desktopOverlay,
          publishedTabLabel(tab, published)
        ),
        ...(file?.relativePath ? { secondaryText: file.relativePath } : {}),
        ...(file?.filePath ? { filePath: file.filePath } : {}),
        ...(browserTab ? { pageId: browserTab.pageIds?.[0] ?? tab.entityId } : {}),
        ...(tab.agentSessionAgent ? { agentSessionAgent: tab.agentSessionAgent } : {}),
        ...(isDirty !== undefined ? { isDirty } : {}),
        createdAt: tab.createdAt
      })
    }
  }
  return out
}

export function readRemoteWorkspaceTabOverview(
  ws: WorkspaceIdentity,
  session: RemoteServerUpstreamSession | undefined,
  readOverlay: (environmentId: string) => PureClientDesktopOverlay | null,
  ownHostClientId: string | null = peekBrowserClientHostId()
): WorkspaceTabOverviewEntry[] {
  return session
    ? buildRemoteWorkspaceTabOverview(
        ws,
        session.cache,
        readOverlay(session.environmentId),
        ownHostClientId
      )
    : []
}
