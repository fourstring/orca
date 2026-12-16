import { createNonSecureContextUuid } from '../../../../../shared/identifiers/non-secure-context-uuid'
import type { AppState } from '../../types'
import { appendInlineChatRecovery, areFloatingWindowsEqual } from './inline-chat-state-equality'
import {
  canReselectDirtyDiff,
  detachInlineChatDraft,
  parkInlineChatThread
} from './inline-chat-thread-owner'
import type {
  InlineChatComposerState,
  InlineChatFloatingDraftWindowState,
  InlineChatFloatingThreadWindowState,
  InlineChatFloatingWindowState,
  InlineChatParkedComposer,
  InlineChatRecovery,
  InlineChatRememberedFileWindow
} from './inline-chat-store-types'

const MAX_PARKED_COMPOSERS = 32
type ComposerWindows = Pick<AppState, 'inlineChatFloatingWindow' | 'inlineChatHiddenByFileId'>

export function boundedInlineChatSlots(
  slots: InlineChatParkedComposer[]
): InlineChatParkedComposer[] {
  if (slots.length > MAX_PARKED_COMPOSERS) {
    const empty = slots.findIndex((item) => !item.composer)
    const oldest =
      empty === -1 ? slots.findIndex((item) => !item.composer?.attempt?.pending) : empty
    slots.splice(Math.max(0, oldest), 1)
  }
  return slots
}

function parkInlineChatDraft(draft: InlineChatFloatingDraftWindowState) {
  const input = draft.composer
  if (!input?.attempt && !input?.text && !input?.paths.length && !input?.uploadedPaths?.length) {
    return undefined
  }
  const { fileId: _file, parkedComposers: _slots, rememberedOwner: _owner, ...creating } = draft
  return creating
}

export function moveInlineChatComposer(
  previous: InlineChatFloatingWindowState | null,
  next: InlineChatFloatingWindowState,
  forgetPrevious = false
): InlineChatFloatingWindowState {
  if (
    !previous ||
    previous.hostId !== next.hostId ||
    previous.worktree !== next.worktree ||
    previous.fileId !== next.fileId ||
    previous.worktreeId !== next.worktreeId ||
    (previous.filePath !== next.filePath && !previous.fileId)
  ) {
    return { ...next, composerId: createNonSecureContextUuid(), parkedComposers: undefined }
  }
  if (previous.rememberedOwner && !next.rememberedOwner) {
    next = { ...next, rememberedOwner: previous.rememberedOwner }
  }
  if (next.mode === 'draft' && previous.mode === 'draft' && previous.composer?.attempt?.pending) {
    return previous
  }
  if (
    (previous.mode === 'thread' &&
      next.mode === 'thread' &&
      previous.sessionId === next.sessionId &&
      previous.threadId === next.threadId) ||
    (previous.mode === 'draft' && next.mode === 'draft' && previous.draftId === next.draftId)
  ) {
    return {
      ...next,
      ...(previous.mode === 'thread' ? { parkedDraft: previous.parkedDraft } : {}),
      composerId: previous.composerId,
      composer: previous.composer,
      parkedComposers: previous.parkedComposers
    }
  }
  const slots = previous.parkedComposers ?? []
  const restored =
    next.mode === 'thread'
      ? slots.find((item) => item.sessionId === next.sessionId && item.threadId === next.threadId)
      : undefined
  const parked = slots.filter((item) => item !== restored)
  const leaving = !forgetPrevious && previous.mode === 'thread' && parkInlineChatThread(previous)
  if (leaving) {
    parked.push(leaving)
  }
  const unbound = previous.mode === 'draft' ? previous : previous.parkedDraft
  if (
    next.mode === 'draft' &&
    next.range &&
    !next.existingAnchorId &&
    unbound &&
    (unbound.range === null ||
      ((unbound.dirtyBuffer ? canReselectDirtyDiff(unbound, next) : unbound.range !== next.range) &&
        unbound.filePath === next.filePath &&
        unbound.isDiffOriginalSide === next.isDiffOriginalSide &&
        unbound.viewTarget.kind !== 'commit' &&
        next.viewTarget.kind !== 'commit' &&
        next.draftId !== unbound.draftId &&
        !next.composer)) &&
    !unbound.existingAnchorId &&
    !unbound.composer?.attempt?.pending
  ) {
    const sameRequest = areFloatingWindowsEqual(next, {
      ...unbound,
      fileId: next.fileId,
      draftId: next.draftId,
      resolutionKey: next.resolutionKey,
      anchorRect: next.anchorRect
    })
    return {
      ...next,
      composer:
        unbound.composer?.attempt && (!sameRequest || unbound.dirtyBuffer)
          ? { ...unbound.composer, attempt: undefined }
          : (unbound.composer ?? next.composer),
      composerId: createNonSecureContextUuid(),
      parkedComposers: boundedInlineChatSlots(parked)
    }
  }
  if (next.mode === 'draft' && previous.mode === 'thread' && previous.parkedDraft) {
    if (next.draftId !== previous.parkedDraft.draftId) {
      return previous
    }
    return {
      ...previous.parkedDraft,
      fileId: previous.fileId,
      rememberedOwner: previous.rememberedOwner,
      parkedComposers: boundedInlineChatSlots(parked)
    }
  }
  return {
    ...next,
    ...(next.mode === 'thread'
      ? {
          parkedDraft:
            previous.mode === 'draft' ? parkInlineChatDraft(previous) : previous.parkedDraft
        }
      : {}),
    composerId: restored?.composerId ?? createNonSecureContextUuid(),
    composer: restored?.composer ?? (next.mode === 'draft' ? next.composer : undefined),
    parkedComposers: boundedInlineChatSlots(parked)
  }
}

export function survivingInlineChatWindow(
  win: InlineChatFloatingThreadWindowState
): InlineChatFloatingWindowState | null {
  if (win.parkedDraft && !win.historyOnly) {
    return {
      ...win.parkedDraft,
      parkedComposers: win.parkedComposers,
      fileId: win.fileId,
      rememberedOwner: win.rememberedOwner
    }
  }
  const survivor = win.parkedComposers?.findLast((item) => item.composer)
  return survivor ? moveInlineChatComposer(win, { ...win, ...survivor }, true) : null
}

export function forgetInlineChatComposers<Window extends InlineChatRememberedFileWindow>(
  win: Window,
  anchorId: string,
  threadId?: string
): Window {
  if (!threadId && win.mode === 'thread' && win.parkedDraft?.existingAnchorId === anchorId) {
    win = { ...win, parkedDraft: detachInlineChatDraft(win.parkedDraft) }
  }
  const slots = win.parkedComposers
  if (!slots) {
    return win
  }
  const keep = slots.filter((entry) =>
    threadId ? entry.threadId !== threadId : entry.anchorId !== anchorId
  )
  let changed = keep.length !== slots.length
  if (threadId) {
    for (const [index, entry] of keep.entries()) {
      const snapshot = entry.anchorSnapshot
      if (snapshot?.threads.some((thread) => thread.threadId === threadId)) {
        const threads = snapshot.threads.filter((thread) => thread.threadId !== threadId)
        keep[index] = { ...entry, anchorSnapshot: { ...snapshot, threads } }
        changed = true
      }
    }
  }
  return changed ? { ...win, parkedComposers: keep } : win
}

type Change = (current: InlineChatComposerState | undefined) => InlineChatComposerState | undefined

export function recoverInlineChatEdit(
  current: InlineChatComposerState | undefined,
  agent: InlineChatComposerState['agent'],
  text: string,
  uploadedPaths: string[]
): InlineChatComposerState {
  return recoverInput(current, agent, { text, paths: [], uploadedPaths })
}

function recoverInput(
  current: InlineChatComposerState | undefined,
  agent: InlineChatComposerState['agent'],
  addition: InlineChatRecovery
): InlineChatComposerState {
  const attempt = current?.attempt
  const prefix = attempt?.pending ? attempt.recovered : current
  const merged = appendInlineChatRecovery(prefix, addition)
  if (current && attempt?.pending) {
    return { ...current, attempt: { ...attempt, recovered: merged } }
  }
  return {
    permission: 'ask',
    agent,
    ...current,
    ...merged,
    error: attempt?.error ?? merged.error,
    attempt: undefined
  }
}

export function settleInlineChatComposer(
  current: InlineChatComposerState | undefined,
  result: InlineChatComposerState | undefined,
  operation: string
) {
  if (!current?.attempt?.pending || current.attempt.clientOperationId !== operation) {
    return current
  }
  const recovery = current.attempt.recovered
  return recovery ? recoverInput(result, current.agent, recovery) : result
}

function patchComposer<Window extends InlineChatRememberedFileWindow>(
  current: Window,
  source: InlineChatFloatingWindowState,
  change: Change
): Window {
  if (
    source.hostId !== current.hostId ||
    source.worktree !== current.worktree ||
    source.worktreeId !== current.worktreeId ||
    (source.filePath !== current.filePath && (!source.fileId || !source.composerId))
  ) {
    return current
  }
  if (
    source.mode === 'draft' &&
    current.mode === 'thread' &&
    current.parkedDraft?.draftId === source.draftId &&
    current.parkedDraft.composerId === source.composerId
  ) {
    const composer = change(current.parkedDraft.composer)
    return composer === current.parkedDraft.composer
      ? current
      : { ...current, parkedDraft: { ...current.parkedDraft, composer } }
  }
  const matches = (slot: InlineChatParkedComposer) =>
    source.mode === 'thread' &&
    source.composerId === slot.composerId &&
    source.sessionId === slot.sessionId &&
    source.threadId === slot.threadId
  if (
    current.composerId === source.composerId &&
    ((current.mode === 'draft' && source.mode === 'draft' && current.draftId === source.draftId) ||
      (current.mode === 'thread' &&
        source.mode === 'thread' &&
        current.sessionId === source.sessionId &&
        current.threadId === source.threadId))
  ) {
    const composer = change(current.composer)
    return composer === current.composer ? current : { ...current, composer }
  }
  const slot = current.parkedComposers?.find(matches)
  if (!slot) {
    return current
  }
  const composer = change(slot.composer)
  return composer === slot.composer
    ? current
    : {
        ...current,
        parkedComposers: current.parkedComposers?.map((item) =>
          item === slot ? { ...item, composer } : item
        )
      }
}

export function changeInlineChatComposer(
  state: ComposerWindows,
  source: InlineChatFloatingWindowState,
  change: Change
): Partial<ComposerWindows> {
  const active = state.inlineChatFloatingWindow
  if (active && active.fileId === source.fileId) {
    const next = patchComposer(active, source, change)
    return next === active ? state : { inlineChatFloatingWindow: next }
  }
  const fileId = source.fileId
  const hidden = fileId && state.inlineChatHiddenByFileId[fileId]
  if (!fileId || !hidden) {
    return state
  }
  const next = patchComposer(hidden, source, change)
  return next === hidden
    ? state
    : { inlineChatHiddenByFileId: { ...state.inlineChatHiddenByFileId, [fileId]: next } }
}
