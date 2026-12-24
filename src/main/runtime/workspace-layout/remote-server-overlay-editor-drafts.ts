import { projectLayoutGroups } from '../../../shared/workspace-layout/client-views/workspace-layout-group-projection'
import { toRuntimeExecutionHostId } from '../../../shared/execution-host/execution-host'
import {
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import type { WorkspaceShare } from '../../../shared/window-ownership/window-group-claims'
import {
  editorDiffDraftKey,
  editorFileKey,
  editorTabFile
} from '../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import type { EditorDraft } from '../../../shared/workspace-layout/persistence/workspace-layout-beside'
import type { PublishedWorkspaceLayout } from '../../../shared/workspace-layout/published-layout/workspace-layout-published'
import {
  parsePureClientDraftTabKey,
  pureClientDraftTabKey,
  type PureClientDesktopOverlay
} from '../../../shared/workspace-session/pure-client-desktop-overlay'
import type { PersistedOpenFile } from '../../../shared/workspace-session/workspace-session-state-types'
import type { OverlayDraftMutationGuards } from './remote-server-desktop-overlay-mutate'
import type { RemoteServerLayoutCache } from './remote-server-layout-cache'
import { createRemoteOverlayDrafts } from './remote-server-overlay-drafts'
import type { AuthoritativeRemoteLayoutSource } from '../window-ownership/window-draft-handoff-uncertain'

export type RemoteDraftHandoffSource = RemoteDraftHandoffGuard & {
  readonly readActiveDraftsForWindow: (
    envId: string,
    windowKey: string,
    workspaceKey: string
  ) => ReadonlyMap<string, EditorDraft> | undefined
  readonly reconcileBeforeFanout?: (params: {
    readonly envId: string
    readonly statusIdentity: string | null
    readonly touchedWorkspaces: ReadonlySet<string> | 'all'
    readonly authoritativeForUnmoved: boolean
    readonly cache: AuthoritativeRemoteLayoutSource
  }) => WorkspaceIdentity[]
  readonly clearEnvironment?: (
    envId: string,
    options?: { readonly dropUncertain?: boolean }
  ) => void
}

export function mergeRemoteWindowEditorDrafts(
  overlay: Map<string, PersistedOpenFile> | undefined,
  handoffs: ReadonlyMap<string, EditorDraft> | undefined
): ReadonlyMap<string, EditorDraft> | undefined {
  if ((!overlay || overlay.size === 0) && (!handoffs || handoffs.size === 0)) {
    return undefined
  }
  const merged = new Map<string, EditorDraft>()
  if (overlay) {
    for (const [tabKey, file] of overlay) {
      if (file.dirtyDraftContent !== undefined) {
        merged.set(tabKey, {
          dirtyDraftContent: file.dirtyDraftContent,
          ...(file.lastKnownDiskSignature !== undefined
            ? { lastKnownDiskSignature: file.lastKnownDiskSignature }
            : {})
        })
      }
    }
  }
  if (handoffs) {
    for (const [tabKey, draft] of handoffs) {
      merged.set(tabKey, draft)
    }
  }
  return merged.size > 0 ? merged : undefined
}

export type RemoteWindowEditorDraftsReader = (
  windowKey: string,
  workspaceKey: string
) => ReadonlyMap<string, EditorDraft> | undefined

export type RemoteDraftHandoffGuard = {
  readonly hasPendingHandoffForWindow: (
    envId: string,
    windowKey: string,
    worktreeId: string,
    filePath: string,
    mode?: 'edit' | 'diff'
  ) => boolean
  readonly hasHandoffForOtherWindow: (
    envId: string,
    windowKey: string,
    worktreeId: string,
    filePath: string,
    mode?: 'edit' | 'diff'
  ) => boolean
  readonly hasUncertainDraft?: (
    envId: string,
    worktreeId: string,
    filePath: string,
    mode?: 'edit' | 'diff'
  ) => boolean
}

export function visibleEditorDraftsForLayout(
  key: string,
  layout: PublishedWorkspaceLayout,
  readDrafts?: (workspaceKey: string) => ReadonlyMap<string, EditorDraft> | undefined
): Record<string, EditorDraft> | undefined {
  if (!readDrafts) {
    return undefined
  }
  const byTabKey = readDrafts(key)
  if (!byTabKey || byTabKey.size === 0) {
    return undefined
  }
  let out: Record<string, EditorDraft> | undefined
  for (const file of layout.editorFiles) {
    if (file.readOnly === true) {
      continue
    }
    const draft =
      byTabKey.get(pureClientDraftTabKey(layout.worktreeId, file.filePath, 'edit')) ??
      byTabKey.get(file.filePath)
    if (draft !== undefined) {
      ;(out ??= {})[editorFileKey(file)] = draft
    }
  }
  for (const tab of layout.tabs) {
    const ev = tab.editorView
    if (
      tab.kind !== 'diff' ||
      ev?.view.mode !== 'diff' ||
      ev.view.diffSource !== 'unstaged' ||
      ev.file.readOnly === true ||
      (ev.file.worktreeId !== undefined && ev.file.worktreeId !== layout.worktreeId)
    ) {
      continue
    }
    const draft = byTabKey.get(pureClientDraftTabKey(layout.worktreeId, ev.file.filePath, 'diff'))
    if (draft !== undefined) {
      ;(out ??= {})[editorDiffDraftKey(ev.file)] = draft
    }
  }
  return out
}

function isEditorDraftTabHeldOutsideShare(
  layout: PublishedWorkspaceLayout,
  filePath: string,
  mode: 'edit' | 'diff',
  share: WorkspaceShare
): boolean {
  const matchingTabIds = new Set<string>()
  for (const tab of layout.tabs) {
    if (mode === 'edit' && tab.kind === 'editor') {
      const file = editorTabFile(layout, tab.entityId)
      if (file && file.readOnly !== true && file.filePath === filePath) {
        matchingTabIds.add(tab.id)
      }
    } else if (
      mode === 'diff' &&
      tab.kind === 'diff' &&
      tab.editorView?.view.mode === 'diff' &&
      tab.editorView.view.diffSource === 'unstaged' &&
      tab.editorView.file.readOnly !== true &&
      tab.editorView.file.filePath === filePath
    ) {
      matchingTabIds.add(tab.id)
    }
  }
  if (matchingTabIds.size === 0 || share.kind === 'all') {
    return false
  }
  if (share.kind === 'none') {
    return true
  }
  for (const group of layout.groups) {
    if (!share.groupIds.has(group.id) && group.tabIds.some((id) => matchingTabIds.has(id))) {
      return true
    }
  }
  return false
}

/** Lazy guards for editor draft overlay mutations against late source removes/sets and pre-adoption races. */
export function createEditorDraftOverlayGuards(
  cache: RemoteServerLayoutCache | undefined,
  shareForWindow: (windowKey: string, ws: WorkspaceIdentity) => WorkspaceShare,
  envId: string,
  windowKey: string,
  handoffGuard?: RemoteDraftHandoffGuard,
  onDeferred?: (tabKey: string) => void
): OverlayDraftMutationGuards | undefined {
  if (!cache?.hadLiveSnapshot && !handoffGuard) {
    return undefined
  }
  const hostId = toRuntimeExecutionHostId(envId)
  const shareByWorkspace = new Map<string, WorkspaceShare>()
  const shareOf = (workspaceKey: string): WorkspaceShare => {
    let share = shareByWorkspace.get(workspaceKey)
    if (!share) {
      share = shareForWindow(windowKey, workspaceIdentityOf(hostId, workspaceKey))
      shareByWorkspace.set(workspaceKey, share)
    }
    return share
  }
  return {
    hasPendingHandoffForWindow: handoffGuard
      ? (tabKey) => {
          const parsed = parsePureClientDraftTabKey(tabKey)
          return parsed
            ? handoffGuard.hasPendingHandoffForWindow(
                envId,
                windowKey,
                parsed.worktreeId,
                parsed.filePath,
                parsed.mode
              )
            : false
        }
      : undefined,
    hasUncertainTransfer: handoffGuard?.hasUncertainDraft
      ? (tabKey) => {
          const parsed = parsePureClientDraftTabKey(tabKey)
          return parsed
            ? handoffGuard.hasUncertainDraft!(
                envId,
                parsed.worktreeId,
                parsed.filePath,
                parsed.mode
              )
            : false
        }
      : undefined,
    ...(onDeferred ? { onDeferred } : {}),
    heldOutsideWindow: (tabKey) => {
      const parsed = parsePureClientDraftTabKey(tabKey)
      if (!parsed) {
        return false
      }
      if (
        handoffGuard?.hasHandoffForOtherWindow(
          envId,
          windowKey,
          parsed.worktreeId,
          parsed.filePath,
          parsed.mode
        )
      ) {
        return true
      }
      const layout = cache?.hadLiveSnapshot ? cache.get(parsed.worktreeId) : undefined
      return layout
        ? isEditorDraftTabHeldOutsideShare(
            layout,
            parsed.filePath,
            parsed.mode,
            shareOf(parsed.worktreeId)
          )
        : false
    }
  }
}
export function projectShareLayoutForDrafts(
  share: WorkspaceShare,
  full: PublishedWorkspaceLayout | undefined
): PublishedWorkspaceLayout | undefined {
  return !full || share.kind === 'none'
    ? undefined
    : share.kind === 'all'
      ? full
      : projectLayoutGroups(full, share.groupIds)
}

export function createFanoutOverlayDrafts(
  cache: RemoteServerLayoutCache,
  readOverlay: (() => PureClientDesktopOverlay | null) | undefined,
  readWindowEditorDrafts: RemoteWindowEditorDraftsReader | undefined
) {
  return (windowKey: string, shareOf: (key: string) => WorkspaceShare) =>
    createRemoteOverlayDrafts(
      readOverlay,
      readWindowEditorDrafts
        ? {
            readDrafts: (workspaceKey) => readWindowEditorDrafts(windowKey, workspaceKey),
            getProjectedLayout: (key) => projectShareLayoutForDrafts(shareOf(key), cache.get(key))
          }
        : undefined
    )
}
