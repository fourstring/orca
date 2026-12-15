import {
  doesInlineChatSelectionMatchBufferText,
  doesInlineChatSelectionMatchLines
} from '../../../../shared/inline-chat/inline-chat-path-validation'
import { resolveInlineChatSelectionEligibility } from '@/components/editor/agent-selection/inline-chat-selection-eligibility'
import { flushInlineChatDirtySourceIfRegistered } from '@/components/editor/agent-selection/inline-chat-selection-verification'
import { useAppStore } from '@/store'
import {
  inlineChatDraftOwner,
  readInlineChatDraftSource,
  type InlineChatDraftSource
} from '@/store/slices/inline-chat/inline-chat-draft-source'
import {
  areFloatingWindowsEqual,
  areInlineChatViewTargetsEqual
} from '@/store/slices/inline-chat/inline-chat-state-equality'
import type { InlineChatFloatingDraftWindowState } from '@/store/slices/inline-chat/inline-chat-store-types'
import { isInlineChatCurrent } from './inline-chat-floating-owner'

type DraftSelection = Pick<
  InlineChatFloatingDraftWindowState,
  'range' | 'selectedRawText' | 'dirtyBuffer' | 'indexBaselineKey' | 'viewTarget'
>

export function matchesInlineChatDraftSource(
  { range, selectedRawText, dirtyBuffer, indexBaselineKey, viewTarget }: DraftSelection,
  source: InlineChatDraftSource | undefined,
  live?: { isDirty: boolean; liveText?: string },
  diskSignature?: string
) {
  if (!range) {
    return false
  }
  if (viewTarget.kind === 'commit') {
    return true
  }
  if (viewTarget.kind === 'index') {
    return Boolean(indexBaselineKey && source?.baselineKey === indexBaselineKey)
  }
  if (dirtyBuffer?.kind === 'full') {
    return doesInlineChatSelectionMatchBufferText(dirtyBuffer.content, range, selectedRawText)
  }
  if (dirtyBuffer?.kind === 'hunks') {
    const span = range.endLine - range.startLine + 1
    return (
      dirtyBuffer.selectedLines.length === span &&
      doesInlineChatSelectionMatchLines(
        dirtyBuffer.selectedLines,
        { ...range, startLine: 1, endLine: span },
        selectedRawText
      )
    )
  }
  const baseline = source?.baselineText
  return (
    baseline !== undefined &&
    (!diskSignature || diskSignature === source?.baselineKey) &&
    (!live?.isDirty || live.liveText === baseline) &&
    doesInlineChatSelectionMatchBufferText(baseline, range, selectedRawText)
  )
}

export function isCurrentInlineChatDraft(win: InlineChatFloatingDraftWindowState) {
  const current = useAppStore.getState().inlineChatFloatingWindow
  return (
    current?.mode === 'draft' &&
    current.composer === win.composer &&
    current.range === win.range &&
    Boolean(win.existingAnchorId || win.range) &&
    areFloatingWindowsEqual(current, win)
  )
}

export function canSubmitInlineChatDraft(win: InlineChatFloatingDraftWindowState) {
  const stillCurrent = () =>
    isInlineChatCurrent(win) &&
    areFloatingWindowsEqual(useAppStore.getState().inlineChatFloatingWindow, win)
  if (win.existingAnchorId || win.viewTarget.kind === 'commit') {
    return stillCurrent()
  }
  if (win.dirtyBuffer && win.viewTarget.kind !== 'index') {
    return (
      stillCurrent() &&
      Boolean(inlineChatDraftOwner(useAppStore.getState(), win)) &&
      matchesInlineChatDraftSource(win, undefined)
    )
  }
  const side = win.isDiffOriginalSide
    ? 'original'
    : win.surfaceKind === 'monaco-diff-modified'
      ? 'modified'
      : undefined
  const eligible = () =>
    resolveInlineChatSelectionEligibility({
      state: useAppStore.getState(),
      relativePath: win.filePath,
      worktreeId: win.worktreeId,
      side,
      context: { fileId: win.fileId, surfaceKind: win.surfaceKind }
    })
  const initial = eligible()
  if (!initial || initial.hostId !== win.hostId || !win.fileId || initial.fileId !== win.fileId) {
    return false
  }
  flushInlineChatDirtySourceIfRegistered(initial.dirtySourceFileId)
  const state = useAppStore.getState()
  const live = eligible()
  return (
    stillCurrent() &&
    live?.hostId === win.hostId &&
    live.fileId === win.fileId &&
    areInlineChatViewTargetsEqual(live.viewTarget, win.viewTarget) &&
    matchesInlineChatDraftSource(
      win,
      readInlineChatDraftSource(state, win),
      live,
      live.openFile?.lastKnownDiskSignature
    )
  )
}
