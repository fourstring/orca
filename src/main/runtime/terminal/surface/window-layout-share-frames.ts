// Turns the shared layout's frames into one window's frames: all of a workspace, part of it, or none.

import type { WorkspaceShare } from '../../../../shared/window-ownership/window-group-claims'
import {
  editorDiffDraftKey,
  editorFileKey
} from '../../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import type { EditorDraft } from '../../../../shared/workspace-layout/persistence/workspace-layout-beside'
import type { PublishedWorkspaceLayout } from '../../../../shared/workspace-layout/published-layout/workspace-layout-published'
import type { WorkspaceLayoutRecordChange } from '../../../../shared/workspace-layout/published-layout/workspace-layout-records'
import type { createWindowDraftSync } from './window-layout-editor-drafts'
import type { GroupShareChange, WindowGroupShareProjector } from './window-layout-group-share'

type DrawnShare = Exclude<WorkspaceShare, { kind: 'none' }>

/** Narrow an all-share draft map to the editor files and unstaged diffs currently visible in `layout`. */
export function visibleAllShareDrafts(
  layout: PublishedWorkspaceLayout | undefined,
  drafts: Record<string, EditorDraft> | undefined
): Record<string, EditorDraft> | undefined {
  if (!layout || !drafts) {
    return drafts
  }
  const visibleKeys = new Set<string>()
  for (const file of layout.editorFiles) {
    if (file.readOnly !== true) {
      visibleKeys.add(editorFileKey(file))
    }
  }
  for (const tab of layout.tabs) {
    const ev = tab.editorView
    if (
      tab.kind === 'diff' &&
      ev?.view.mode === 'diff' &&
      ev.view.diffSource === 'unstaged' &&
      ev.file.readOnly !== true
    ) {
      visibleKeys.add(editorDiffDraftKey(ev.file))
    }
  }
  const kept = Object.entries(drafts).filter(([key]) => visibleKeys.has(key))
  return kept.length > 0 ? Object.fromEntries(kept) : undefined
}

const PRESENCE_PROBE_DRAFT: EditorDraft = { dirtyDraftContent: '' }

/** Prune adopted-only cache draft keys whose last visible tab closed, returning newly unreferenced keys. */
export function takeClosedAdoptedDraftKeys(
  adopted: Set<string> | undefined,
  nextDrafts: Readonly<Record<string, EditorDraft>> | undefined,
  filterVisible: (probe: Record<string, EditorDraft>) => Record<string, EditorDraft> | undefined
): string[] {
  if (!adopted || adopted.size === 0) {
    return []
  }
  const probe: Record<string, EditorDraft> = {}
  for (const draftKey of adopted) {
    if (nextDrafts && draftKey in nextDrafts) {
      adopted.delete(draftKey)
    } else {
      probe[draftKey] = PRESENCE_PROBE_DRAFT
    }
  }
  const probeKeys = Object.keys(probe)
  if (probeKeys.length === 0) {
    return []
  }
  const stillVisible = filterVisible(probe)
  const closed = probeKeys.filter((k) => !stillVisible || !(k in stillVisible))
  for (const draftKey of closed) {
    adopted.delete(draftKey)
  }
  return closed
}

function isDraftStructuralForAll(
  change: Extract<WorkspaceLayoutRecordChange, { change: 'records' }>
): boolean {
  if (change.workspace || change.editorFiles || change.editorDrafts) {
    return true
  }
  if (!change.tabs) {
    return false
  }
  if ((change.tabs.removed?.length ?? 0) > 0) {
    return true
  }
  return Boolean(change.tabs.set?.some((tab) => tab.kind === 'editor' || tab.kind === 'diff'))
}

export function createWindowShareFrames(params: {
  readonly shareOf: (key: string) => WorkspaceShare
  readonly drawn: Set<string>
  readonly groups: WindowGroupShareProjector
  readonly drafts: ReturnType<typeof createWindowDraftSync>
  readonly getShownLayout: (key: string) => PublishedWorkspaceLayout | undefined
}) {
  const { shareOf, drawn, groups, drafts } = params
  /** The window's part of a layout, whole, with its drafts and browser state. */
  const whole = (
    key: string,
    share: DrawnShare,
    layout: PublishedWorkspaceLayout
  ): PublishedWorkspaceLayout => {
    drawn.add(key)
    if (share.kind === 'all') {
      groups.forget(key)
      return drafts.attach(key, layout)
    }
    return drafts.attach(key, groups.whole(key, layout, share.groupIds))
  }
  const drop = (key: string): boolean => {
    if (!drawn.delete(key)) {
      return false
    }
    groups.forget(key)
    drafts.forget(key)
    return true
  }
  const withDrafts = (key: string, result: GroupShareChange) => {
    const { change, structural } = result
    if (change?.change === 'layout') {
      return { ...change, layout: drafts.attach(key, change.layout) }
    }
    const editorDrafts = structural ? drafts.refilter(key) : undefined
    if (!editorDrafts) {
      return change
    }
    return change?.change === 'records'
      ? { ...change, editorDrafts }
      : { key, change: 'records' as const, editorDrafts }
  }
  const project = (change: WorkspaceLayoutRecordChange): WorkspaceLayoutRecordChange | null => {
    const { key } = change
    const share = shareOf(key)
    if (share.kind === 'none' || change.change === 'removed') {
      return drop(key) ? { key, change: 'removed' } : null
    }
    if (change.change === 'layout') {
      return { key, change: 'layout', layout: whole(key, share, change.layout) }
    }
    // New to this window, or it switched between all of the workspace and part of it.
    if (!drawn.has(key) || (share.kind === 'all') === groups.has(key)) {
      const full = params.getShownLayout(key)
      return full ? { key, change: 'layout', layout: whole(key, share, full) } : null
    }
    if (share.kind === 'all') {
      if (!isDraftStructuralForAll(change)) {
        return change
      }
      const editorDrafts = drafts.refilter(key)
      return editorDrafts ? { ...change, editorDrafts } : change
    }
    return withDrafts(
      key,
      groups.records(change, share.groupIds, () => params.getShownLayout(key))
    )
  }

  /** After a claim change: the window holds the flushed layout or its part of it, so send only what its part gains or loses. */
  const ownerChange = (
    key: string,
    share: DrawnShare,
    layout: PublishedWorkspaceLayout
  ): WorkspaceLayoutRecordChange | null =>
    share.kind === 'groups' && drawn.has(key)
      ? withDrafts(
          key,
          groups.has(key)
            ? groups.rediff(key, layout, share.groupIds)
            : groups.narrow(key, layout, share.groupIds)
        )
      : { key, change: 'layout', layout: whole(key, share, layout) }

  return { whole, drop, project, ownerChange }
}
