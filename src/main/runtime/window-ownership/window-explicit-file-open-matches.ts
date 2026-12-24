import { createHash } from 'node:crypto'
import type { ExecutionHostId } from '../../../shared/execution-host/execution-host'
import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import { ownerOfGroup } from '../../../shared/window-ownership/window-group-claims'
import {
  addressesFile,
  tabsPoppedOutWith
} from '../../../shared/window-ownership/window-group-layout-moves'
import type {
  ExplicitOpenFileConflictTab,
  ExplicitOpenFileResource
} from '../../../shared/window-ownership/window-open-file'
import { sameEditorResource } from '../../../shared/workspace-layout/editor-tabs/editor-resource-identity'
import { editorTabFile } from '../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import type {
  LayoutTab,
  WorkspaceLayout
} from '../../../shared/workspace-layout/workspace-layout-model'
import type { GroupTransferContext } from './window-group-commit'
import { groupOfTab, ownershipLevelsOf } from './window-group-ownership'
import { describeOwnedWindowTitle } from './window-ownership-listing'
import { windowNumberOf, type ExplicitOpenAuth } from './window-explicit-file-open'

export type MatchedFileTab = {
  readonly tab: LayoutTab & { readonly kind: 'editor' | 'diff' }
  readonly groupId: string
  readonly windowKey: string
}

function tabMatchesFile(
  layout: WorkspaceLayout,
  tab: LayoutTab,
  file: ExplicitOpenFileResource,
  hostId: ExecutionHostId
): tab is LayoutTab & { readonly kind: 'editor' | 'diff' } {
  if (tab.kind !== 'editor' && tab.kind !== 'diff') {
    return false
  }
  if (!addressesFile(tab.kind, layout.editorViews?.[tab.id]?.view)) {
    return false
  }
  const actual = layout.editorViews?.[tab.id]?.file ?? editorTabFile(layout, tab.entityId)
  return actual !== undefined && sameEditorResource(actual, file, hostId)
}

export function matchingFileTabs(
  layout: WorkspaceLayout,
  ws: WorkspaceIdentity,
  hostId: ExecutionHostId,
  file: ExplicitOpenFileResource,
  owners: ReturnType<typeof ownershipLevelsOf>
): MatchedFileTab[] {
  const out: MatchedFileTab[] = []
  for (const group of layout.groups) {
    const windowKey = ownerOfGroup(owners, ws, group.id)
    for (const tabId of group.tabOrder) {
      const tab = layout.tabs.find((entry) => entry.id === tabId)
      if (tab && tabMatchesFile(layout, tab, file, hostId)) {
        out.push({ tab, groupId: group.id, windowKey })
      }
    }
  }
  return out
}

export function pickReusableMatch(matches: readonly MatchedFileTab[], layout: WorkspaceLayout) {
  return (
    matches.find((entry) => entry.tab.kind === 'editor') ??
    matches.find((entry) => {
      const view = layout.editorViews?.[entry.tab.id]?.view
      return entry.tab.kind === 'diff' && view?.mode === 'diff' && view.diffSource === 'unstaged'
    })
  )
}

export function pickPreferredMatch(matches: readonly MatchedFileTab[], layout: WorkspaceLayout) {
  return pickReusableMatch(matches, layout) ?? matches[0]
}

export function locateSurvivingTab(
  ctx: GroupTransferContext,
  auth: ExplicitOpenAuth,
  windowKey: string,
  preferredTabId: string,
  file: ExplicitOpenFileResource,
  preferredKind: 'editor' | 'diff'
): MatchedFileTab | null {
  const layout = ctx.state.readWorkspace(auth.ws)
  if (!layout) {
    return null
  }
  const owners = ownershipLevelsOf(ctx.state)
  const matches = matchingFileTabs(layout, auth.ws, auth.hostId, file, owners).filter(
    (entry) => entry.windowKey === windowKey
  )
  return (
    matches.find((entry) => entry.tab.id === preferredTabId) ??
    matches.find((entry) => entry.tab.kind === preferredKind) ??
    matches[0] ??
    null
  )
}

export function buildConflictPayload(
  ctx: GroupTransferContext,
  auth: ExplicitOpenAuth,
  primary: MatchedFileTab,
  fallbackLabel: string
) {
  const { layout } = auth.targetRead
  const { ws, hostId, workspaceKey, owners } = auth
  const siblingIds = tabsPoppedOutWith(layout, primary.tab.id, hostId)
  const overview = ctx.ports.layout.readWorkspaceTabOverview?.(ws) ?? []
  const dirtyByTabId = new Map(overview.map((item) => [item.tabId, item.isDirty]))
  const relatedTabs: ExplicitOpenFileConflictTab[] = []
  for (const tabId of siblingIds) {
    const tab = layout.tabs.find((entry) => entry.id === tabId)
    const groupId = groupOfTab(layout, tabId)
    if (!tab || !groupId || (tab.kind !== 'editor' && tab.kind !== 'diff')) {
      continue
    }
    const windowKey = ownerOfGroup(owners, ws, groupId)
    const windowId = ctx.ports.windows.getWindowId?.(windowKey)
    const reported =
      windowId != null ? ctx.ports.layout.reportedEditorFiles?.(workspaceKey, windowId) : undefined
    const isDirty = Boolean(dirtyByTabId.get(tabId) || reported?.[tab.entityId]?.isDirty)
    const label = ctx.ports.layout.tabLabel?.(ws, tabId)?.trim() || fallbackLabel
    relatedTabs.push({
      windowKey,
      groupId,
      tabId: tab.id,
      entityId: tab.entityId,
      kind: tab.kind,
      label,
      isDirty
    })
  }
  const primaryTab = relatedTabs.find((entry) => entry.tabId === primary.tab.id) ?? relatedTabs[0]
  const holderDoc = primaryTab
    ? ctx.ports.windows.getDocumentGeneration?.(primaryTab.windowKey)
    : null
  if (!primaryTab || !holderDoc) {
    return null
  }
  const canonical = [...relatedTabs]
    .sort((a, b) => a.tabId.localeCompare(b.tabId))
    .map((e) => `${e.windowKey}\0${e.groupId}\0${e.tabId}\0${e.entityId}\0${e.kind}`)
    .join('\n')
  const conflictToken = createHash('sha256').update(canonical).digest('hex').slice(0, 32)
  return {
    status: 'conflict' as const,
    conflictToken,
    holderWindowKey: primaryTab.windowKey,
    holderDoc,
    holderWindowNumber: windowNumberOf(ctx, primaryTab.windowKey),
    holderTitle: describeOwnedWindowTitle(ctx.state, ctx.ports, primaryTab.windowKey),
    primaryTab,
    relatedTabs
  }
}
