// Window writes OpenFile immediately but selects proposed tabs only after main frames draw them. Tab consumers wait via afterPendingTab.

import type { Tab } from '../../../../../../shared/workspace-layout/tab-groups/tab-types'
import { resolveLayoutAuthority } from '@/runtime/workspace-layout/commands/editor-layout-authority'
import { warnEditorIntentUnconfirmed } from './editor-preview-protection'
import {
  armPreviewProposal,
  preparePreview,
  scheduleEditorProposal
} from './editor-preview-proposal'
import { createNonSecureContextUuid as createBrowserUuid } from '../../../../../../shared/identifiers/non-secure-context-uuid'
import {
  sendLayoutApply,
  type WindowLayoutCommand
} from '@/runtime/workspace-layout/commands/layout-apply-send'
import {
  beginPendingTab,
  isPendingOpenFor,
  afterPendingTab
} from '@/runtime/workspace-layout/intents/layout-owner-pending-tabs'
import { newGroupSplitOf } from '@/runtime/workspace-layout/commands/layout-owner-new-group-split'
import type { AppState } from '../../../types'
import type { EditorTabSelection, OpenFile } from '../types/open-file'
import { isEditorTabContentType, type EditorTabContentType } from './editor-tab-content-type'
import { restorableEditorFile } from './editor-tab-layout-owner'
import { trackTemporaryEditorGroup } from './editor-placement-intent'
import { layoutEditorViewOfOpenFile } from './open-file-layout-view'
import { layoutFrameWorkspace } from '@/runtime/workspace-layout/frames/layout-frame-workspaces'
import { editorTabFile } from '../../../../../../shared/workspace-layout/editor-tabs/workspace-layout-editor-tab-file'
import { sameJson } from '../../../../../../shared/workspace-layout/persistence/workspace-layout-load-report'
import {
  publishEditorFile,
  publishEditorView
} from '../../../../../../shared/workspace-layout/published-layout/workspace-layout-published'

type EditorTabOpen = {
  get?: () => AppState
  fixedTabId?: string
  fileId: string
  worktreeId: string
  contentType: EditorTabContentType
  isPreview: boolean
  /** The group the window resolved; a dead or missing one falls back as today's create does. */
  groupId: string | undefined
  selection: EditorTabSelection
  index?: number
  /** Today's draw, for a twin main may route to a paired server. */
  drawHere: (tabId: string) => Pick<Tab, 'id'> | undefined
}

/** What lets a reload or a second client rebuild the tab: an edit file's record, any view. */
export function editorTabContent(
  file: OpenFile,
  placementWorkspaceId = file.worktreeId
): Pick<Extract<WindowLayoutCommand, { type: 'openEditorTab' }>, 'file' | 'view'> {
  const view = layoutEditorViewOfOpenFile(file, placementWorkspaceId)
  return {
    ...(file.mode === 'edit' && placementWorkspaceId === file.worktreeId
      ? { file: restorableEditorFile(file) }
      : {}),
    ...(view ? { view } : {})
  }
}

function openFileOf(state: AppState, fileId: string): OpenFile | undefined {
  return state.openFiles.find((file) => file.id === fileId)
}

/** A live group of the window's, else its active one, else a root group frames then draw. */
function placementGroupId(
  state: AppState,
  worktreeId: string,
  groupId: string | undefined
): string | undefined {
  const groups = state.groupsByWorktree[worktreeId] ?? []
  const live = (id: string | undefined): id is string =>
    id !== undefined && groups.some((group) => group.id === id)
  if (live(groupId)) {
    return groupId
  }
  const active = state.activeGroupIdByWorktree[worktreeId]
  if (live(active)) {
    return active
  }
  return groups[0]?.id ?? state.ensureWorktreeRootGroup?.(worktreeId, undefined, { freshId: true })
}

/** Return proposed tab ID; null for paired-owned layouts/missing OpenFile means caller draws directly. */
export function openEditorTabThroughLayoutOwner(
  state: AppState,
  open: EditorTabOpen
): string | null {
  const { fileId, worktreeId } = open
  const file = openFileOf(state, fileId)
  // A store without the tab slice draws no tab, as today's optional create does.
  if (!file || !state.createUnifiedTab) {
    return null
  }
  const tabId = open.fixedTabId ?? createBrowserUuid()
  if (open.fixedTabId && isPendingOpenFor(tabId, worktreeId, fileId)) {
    return tabId
  }
  const get = open.get ?? (() => state)
  const authority = resolveLayoutAuthority(state, worktreeId, file)
  if (authority.kind === 'legacyMirror') {
    return null
  }
  const groupId = placementGroupId(state, worktreeId, open.groupId)
  const command: WindowLayoutCommand = {
    type: 'openEditorTab',
    tabId,
    fileId,
    contentType: open.contentType,
    ...editorTabContent(file, worktreeId),
    ...(groupId ? { groupId, ...newGroupSplitOf(state, worktreeId, groupId, tabId) } : {}),
    ...(open.index !== undefined ? { index: open.index } : {})
  }
  const settle = beginPendingTab(tabId, worktreeId, fileId, { kind: 'open', groupId })
  if (groupId) {
    afterPendingTab(
      tabId,
      trackTemporaryEditorGroup(
        get,
        worktreeId,
        groupId,
        !state.groupsByWorktree[worktreeId]?.length
      )
    )
  }
  const current = () => {
    const next = resolveLayoutAuthority(get(), worktreeId, file)
    return authority.kind === 'server'
      ? next.kind === 'server' &&
          next.route.environmentId === authority.route.environmentId &&
          next.route.generation === authority.route.generation
      : authority.kind === 'local' && next.kind === 'local'
  }
  const unconfirmed = (): void => {
    if (!settle.current()) {
      return
    }
    warnEditorIntentUnconfirmed()
    settle(null)
  }
  const show = (shownId: string): void => {
    if (!settle.current()) {
      return
    }
    // A throwing selection must not leave the tab pending: its waiters would never run.
    try {
      const latest = get()
      const tab =
        latest.getTab?.(shownId) ??
        latest.unifiedTabsByWorktree?.[worktreeId]?.find((entry) => entry.id === shownId)
      if (
        !current() ||
        (authority.kind === 'server' &&
          (!tab ||
            tab.worktreeId !== worktreeId ||
            tab.entityId !== fileId ||
            tab.contentType !== open.contentType))
      ) {
        unconfirmed()
        return
      }
      if (tab?.isPreview && !open.isPreview) {
        latest.makePreviewFilePermanent(fileId, shownId)
      }
      selectDrawnEditorTab(latest, worktreeId, shownId, open.selection)
    } finally {
      settle(shownId)
    }
  }
  // A tab main already shows under this id is a repeat open: only main's reply names the tab it kept.
  const frameShowsTab = (): boolean =>
    layoutFrameWorkspace(worktreeId)?.tabs.some((entry) => entry.id === tabId) === true
  const send = async (): Promise<void> => {
    if (!settle.current()) {
      return
    }
    if (!current()) {
      unconfirmed()
      return
    }
    if (open.isPreview) {
      const flushing = preparePreview(get, command, worktreeId)
      if (flushing) {
        await flushing
      }
      if (!settle.current()) {
        return
      }
      armPreviewProposal(get(), worktreeId, command)
    }
    const repeat = frameShowsTab()
    const sent =
      current() &&
      sendLayoutApply(get(), worktreeId, command, {
        ...(!state.groupsByWorktree[worktreeId]?.length && !open.groupId
          ? { implicitEditorRoot: true }
          : {}),
        apply: (result) => (result.editorDisposition ? settle(null) : show(result.tabId ?? tabId)),
        ...(repeat ? {} : { framed: { shows: frameShowsTab, act: () => show(tabId) } }),
        asToday: () => {
          if (!settle.current()) {
            return
          }
          if (!current()) {
            unconfirmed()
            return
          }
          let shownId: string | null = null
          try {
            shownId = open.drawHere(tabId)?.id ?? null
          } finally {
            settle(shownId)
          }
        },
        refused: () => {
          const actual = get().getTab?.(tabId)
          if (
            current() &&
            actual?.entityId === fileId &&
            actual.worktreeId === worktreeId &&
            actual.groupId === groupId &&
            actual.contentType === open.contentType
          ) {
            show(tabId)
          } else {
            unconfirmed()
          }
        }
      })
    if (!sent) {
      unconfirmed()
    }
  }
  scheduleEditorProposal(
    worktreeId,
    groupId,
    tabId,
    authority.kind === 'unavailable'
      ? () => queueMicrotask(unconfirmed)
      : () => {
          void send().catch(unconfirmed)
        }
  )
  return tabId
}

/** Selects the tab main's frame just drew, as today's create selects it; a new preview stays one. */
function selectDrawnEditorTab(
  state: AppState,
  worktreeId: string,
  tabId: string,
  selection: EditorTabSelection
): void {
  if (selection === 'none') {
    return
  }
  state.activateTab?.(tabId, {
    worktreeId,
    preservePreview: true,
    ...(selection === 'background' ? { recordFocus: false } : {})
  })
}

/** Whether main's latest frame shows the tab with this record and view: a reopen sends nothing then. */
function frameHoldsEditorContent(
  tab: Pick<Tab, 'id' | 'entityId' | 'worktreeId'>,
  content: ReturnType<typeof editorTabContent>
): boolean {
  const workspace = layoutFrameWorkspace(tab.worktreeId)
  const shown = workspace?.tabs.find((entry) => entry.id === tab.id)
  if (!workspace || shown?.entityId !== tab.entityId) {
    return false
  }
  const record = content.file && editorTabFile(workspace, tab.entityId)
  return (
    (!content.view || sameJson(shown.editorView ?? null, publishEditorView(content.view))) &&
    (!content.file || (record !== undefined && sameJson(record, publishEditorFile(content.file))))
  )
}

/** An open the window answered with a tab it already shows: main takes its current record and view. */
export function sendReusedEditorTabToLayoutOwner(
  state: AppState,
  tab: Pick<Tab, 'id' | 'entityId' | 'worktreeId' | 'groupId' | 'contentType'>
): void {
  const file = openFileOf(state, tab.entityId)
  if (!file || !isEditorTabContentType(tab.contentType)) {
    return
  }
  const authority = resolveLayoutAuthority(state, tab.worktreeId, file)
  if (authority.kind === 'legacyMirror' || authority.kind === 'unavailable') {
    return
  }
  const content = editorTabContent(file, tab.worktreeId)
  if ((!content.file && !content.view) || frameHoldsEditorContent(tab, content)) {
    return
  }
  const keep = (): void => {}
  sendLayoutApply(
    state,
    tab.worktreeId,
    {
      type: 'openEditorTab',
      tabId: tab.id,
      fileId: tab.entityId,
      contentType: tab.contentType,
      ...content,
      groupId: tab.groupId
    },
    { apply: keep, asToday: keep }
  )
}
