import { canReplacePreviewContentType } from '../../../../../../shared/workspace-layout/tab-groups/tab-order'
import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import { resolveLayoutAuthority } from '@/runtime/workspace-layout/commands/editor-layout-authority'
import { flushEditorPreview } from '@/components/editor/save/flush/editor-pending-flush'
import {
  canReplaceEditorPreview,
  hasUnsavedEditorView,
  relatedEditorViews,
  trackEditorOpen,
  warnEditorIntentUnconfirmed
} from './editor-preview-protection'
import { areEditorPreviewTabsEnabled } from './editor-preview-tab-setting'
import type { WindowLayoutCommand } from '@/runtime/workspace-layout/commands/window-layout-command'
import {
  afterPendingTab,
  isPendingTab
} from '@/runtime/workspace-layout/intents/layout-owner-pending-tabs'
import type { AppState } from '../../../types'
import { firstOpenFileById } from './workspace-editor-files'

export function preparePreview(
  get: () => AppState,
  command: Extract<WindowLayoutCommand, { type: 'openEditorTab' }>,
  worktreeId: string
): void | Promise<void> {
  const state = get()
  const { groupId, contentType } = command
  if (!groupId || !areEditorPreviewTabsEnabled(state)) {
    return
  }
  const authority = resolveLayoutAuthority(state, worktreeId)
  if (authority.kind === 'unavailable' || authority.kind === 'legacyMirror') {
    return
  }
  if (authority.kind === 'server' && !authority.route.guardedPreview) {
    toast.info(
      translate(
        'editor.guardedPreviewUnavailable',
        'This server does not support safe preview replacement. Opening a regular tab.'
      ),
      { id: 'editor-legacy-preview' }
    )
    return
  }
  const incoming = firstOpenFileById(state.openFiles, command.fileId)
  if (
    !incoming ||
    relatedEditorViews(state, incoming).some((file) => hasUnsavedEditorView(state, file))
  ) {
    return
  }
  const previews = (state.unifiedTabsByWorktree[worktreeId] ?? []).filter(
    (tab) =>
      tab.groupId === groupId &&
      tab.isPreview &&
      canReplacePreviewContentType(contentType, tab.contentType)
  )
  if (previews.length === 0) {
    command.preview = true
    command.expectedPreview = null
    return
  }
  const choose = (index: number): void | Promise<void> => {
    const candidate = previews[index]
    if (!candidate) {
      return
    }
    const previous = firstOpenFileById(get().openFiles, candidate.entityId)
    if (!previous || candidate.isPinned) {
      return choose(index + 1)
    }
    const ids = relatedEditorViews(get(), previous).map((view) => view.id)
    const check = (flushed: boolean): void | Promise<void> => {
      const latest = get()
      const tab = latest.unifiedTabsByWorktree[worktreeId]?.find(
        (entry) => entry.id === candidate.id
      )
      if (
        !flushed ||
        !tab ||
        tab.entityId !== candidate.entityId ||
        tab.groupId !== groupId ||
        tab.contentType !== candidate.contentType ||
        !areEditorPreviewTabsEnabled(latest) ||
        !latest.groupsByWorktree[worktreeId]?.some(
          (group) => group.id === groupId && group.tabOrder.includes(tab.id)
        ) ||
        !relatedEditorViews(latest, previous).every((view) => ids.includes(view.id)) ||
        !canReplaceEditorPreview(latest, tab)
      ) {
        return choose(index + 1)
      }
      command.preview = true
      command.expectedPreview = { groupId, tabId: tab.id, entityId: tab.entityId }
    }
    try {
      const flushed = flushEditorPreview(get, ids)
      return typeof flushed === 'boolean' ? check(flushed) : flushed.then(check, () => check(false))
    } catch {
      warnEditorIntentUnconfirmed()
      return choose(index + 1)
    }
  }
  return choose(0)
}

const groupProposals = new Map<string, string>()

export function armPreviewProposal(
  state: AppState,
  worktreeId: string,
  command: Extract<WindowLayoutCommand, { type: 'openEditorTab' }>
): void {
  const expected = command.expectedPreview
  if (!expected) {
    return
  }
  const current = state.unifiedTabsByWorktree[worktreeId]?.find((tab) => tab.id === expected.tabId)
  if (
    !current ||
    current.groupId !== expected.groupId ||
    current.entityId !== expected.entityId ||
    !canReplaceEditorPreview(state, current) ||
    !areEditorPreviewTabsEnabled(state)
  ) {
    delete command.preview
    delete command.expectedPreview
    return
  }
  afterPendingTab(
    command.tabId,
    trackEditorOpen(worktreeId, current.id, current.groupId, command.tabId)
  )
}

export function scheduleEditorProposal(
  worktreeId: string,
  groupId: string | undefined,
  tabId: string,
  send: () => void
): void {
  const key = `${worktreeId}\0${groupId ?? ''}`
  const previous = groupProposals.get(key)
  groupProposals.set(key, tabId)
  const finish = trackEditorOpen(worktreeId, tabId, groupId)
  afterPendingTab(tabId, () => {
    finish()
    if (groupProposals.get(key) === tabId) {
      groupProposals.delete(key)
    }
  })
  if (previous && previous !== tabId && isPendingTab(previous)) {
    afterPendingTab(previous, () => queueMicrotask(send))
  } else {
    send()
  }
}
