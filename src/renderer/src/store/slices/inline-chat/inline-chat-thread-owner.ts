import type { ResolvedInlineAnchor } from '../../../../../shared/inline-chat/inline-chat-types'
import type { InlineChatReanchorRequest } from '@/runtime/inline-chat/inline-chat-rpc-client'
import { areResolvedInlineAnchorsEqual } from './inline-chat-state-equality'
import { sameSectionOwner } from './inline-chat-store-keys'
import type {
  InlineChatFloatingDraftWindowState,
  InlineChatFloatingThreadWindowState,
  InlineChatParkedComposer,
  InlineChatSurfaceKind
} from './inline-chat-store-types'

export type InlineChatWindowReanchorTarget = Pick<
  InlineChatParkedComposer,
  'filePath' | 'viewTarget'
> &
  Partial<Pick<InlineChatParkedComposer, 'resolutionKey' | 'surfaceKind'>> & {
    selection?: InlineChatReanchorRequest
  }

type ThreadOwner = Pick<InlineChatParkedComposer, 'anchorId' | 'threadId' | 'sessionId'>

export function canReselectDirtyDiff(
  previous: NonNullable<InlineChatFloatingThreadWindowState['parkedDraft']>,
  next: InlineChatFloatingDraftWindowState
) {
  return Boolean(
    previous.proof?.viewStateId &&
    previous.proof.viewStateId === next.proof?.viewStateId &&
    previous.proof.pairingRevision === next.proof.pairingRevision &&
    previous.filePath === next.filePath &&
    previous.surfaceKind === 'monaco-diff-modified' &&
    previous.surfaceKind === next.surfaceKind &&
    sameSectionOwner(previous.section, next.section) &&
    previous.viewTarget.kind === 'working-tree' &&
    next.viewTarget.kind === 'working-tree'
  )
}

export function verifiedInlineChatSnapshot(
  owner: ThreadOwner,
  snapshot: ResolvedInlineAnchor | null
): ResolvedInlineAnchor | null {
  return snapshot?.anchorId === owner.anchorId &&
    snapshot.threads.some(
      (thread) =>
        thread.anchorId === owner.anchorId &&
        thread.threadId === owner.threadId &&
        thread.sessionId === owner.sessionId
    )
    ? snapshot
    : null
}

export function parkInlineChatThread(
  win: Omit<InlineChatFloatingThreadWindowState, 'fileId'>
): InlineChatParkedComposer | undefined {
  if (!win.composerId) {
    return undefined
  }
  return {
    composerId: win.composerId,
    anchorId: win.anchorId,
    threadId: win.threadId,
    sessionId: win.sessionId,
    composer: win.composer,
    filePath: win.filePath,
    viewTarget: win.viewTarget,
    resolutionKey: win.resolutionKey,
    surfaceKind: win.surfaceKind,
    section: win.section,
    historyOnly: win.historyOnly,
    anchorRect: win.anchorRect,
    anchorSnapshot: verifiedInlineChatSnapshot(win, win.anchorSnapshot)
  }
}

export function retargetSnapshotAnchorId(
  snapshot: ResolvedInlineAnchor | null,
  survivingAnchorId: string
): ResolvedInlineAnchor | null {
  if (!snapshot || snapshot.anchorId === survivingAnchorId) {
    return snapshot
  }
  return {
    ...snapshot,
    anchorId: survivingAnchorId,
    threads: snapshot.threads.map((thread) =>
      thread.anchorId === survivingAnchorId ? thread : { ...thread, anchorId: survivingAnchorId }
    )
  }
}

function destinationSurface(
  previous: InlineChatSurfaceKind,
  target?: InlineChatWindowReanchorTarget
) {
  const surface = target?.surfaceKind ?? previous
  return surface === 'monaco-diff-original' &&
    (target?.viewTarget.kind === 'working-tree' || target?.viewTarget.kind === 'folder')
    ? 'monaco-diff-modified'
    : surface
}

type DraftOwner = Omit<InlineChatFloatingDraftWindowState, 'fileId'>

function draftSelection(selection?: InlineChatReanchorRequest) {
  return {
    range: selection?.range ?? null,
    selectedRawText: selection?.selectedRawText ?? '',
    selectedVisibleText: selection?.selectedVisibleText ?? null,
    visibleTextOccurrence: selection?.visibleTextOccurrence ?? null,
    mdBlockStartLine: selection?.mdBlockStartLine ?? null,
    mdBlockEndLine: selection?.mdBlockEndLine ?? null,
    dirtyBuffer: selection?.dirtyBuffer,
    languageId: null
  }
}

export function detachInlineChatDraft<Draft extends DraftOwner>(draft: Draft): Draft {
  const composer = draft.composer
  return {
    ...draft,
    ...(!draft.reanchor || draft.reanchor.phase === 'event' ? draftSelection() : {}),
    existingAnchorId: null,
    reanchor: undefined,
    composer:
      composer?.attempt && !composer.attempt.pending
        ? { ...composer, attempt: undefined }
        : composer
  }
}

export function retargetInlineChatDraft<Draft extends DraftOwner>(
  draft: Draft,
  from: string,
  anchorId: string,
  target?: InlineChatWindowReanchorTarget,
  anchorFilePath?: string
): Draft {
  if (draft.existingAnchorId !== from && draft.existingAnchorId !== anchorId) {
    return draft
  }
  const path = anchorFilePath ?? target?.filePath ?? ''
  const matching =
    draft.existingAnchorId === anchorId &&
    draft.reanchor?.from === from &&
    draft.reanchor.path === path
  if (!target) {
    if (matching && draft.reanchor?.phase === 'reply') {
      return { ...draft, reanchor: { from, path, phase: 'confirmed' } }
    }
    if (draft.existingAnchorId !== from) {
      return draft
    }
    return {
      ...draft,
      ...draftSelection(),
      existingAnchorId: anchorId,
      reanchor: { from, path, phase: 'event' }
    }
  }
  const surfaceKind = destinationSurface(draft.surfaceKind, target)
  return {
    ...draft,
    ...draftSelection(target.selection),
    reanchor: target.selection
      ? {
          from,
          path,
          phase: matching && draft.reanchor?.phase === 'event' ? 'confirmed' : 'reply'
        }
      : undefined,
    existingAnchorId: anchorId,
    surfaceKind,
    isDiffOriginalSide: surfaceKind === 'monaco-diff-original',
    filePath: target.filePath,
    viewTarget: target.viewTarget,
    resolutionKey: target.resolutionKey === undefined ? draft.resolutionKey : target.resolutionKey
  }
}

export function retargetInlineChatThread<
  Owner extends InlineChatFloatingThreadWindowState | InlineChatParkedComposer
>(
  owner: Owner,
  from: string,
  anchorId: string,
  updatedAnchor?: ResolvedInlineAnchor | null,
  target?: InlineChatWindowReanchorTarget
): Owner {
  if (owner.anchorId !== from && owner.anchorId !== anchorId) {
    return owner
  }
  const anchorSnapshot =
    updatedAnchor === undefined
      ? retargetSnapshotAnchorId(owner.anchorSnapshot, anchorId)
      : verifiedInlineChatSnapshot({ ...owner, anchorId }, updatedAnchor)
  const filePath = target?.filePath ?? owner.filePath
  const viewTarget = target?.viewTarget ?? owner.viewTarget
  const surfaceKind = destinationSurface(owner.surfaceKind, target)
  const resolutionKey =
    target?.resolutionKey === undefined ? owner.resolutionKey : target.resolutionKey
  if (
    owner.anchorId === anchorId &&
    filePath === owner.filePath &&
    viewTarget === owner.viewTarget &&
    surfaceKind === owner.surfaceKind &&
    resolutionKey === owner.resolutionKey &&
    areResolvedInlineAnchorsEqual(owner.anchorSnapshot, anchorSnapshot)
  ) {
    return owner
  }
  return { ...owner, anchorId, filePath, viewTarget, surfaceKind, resolutionKey, anchorSnapshot }
}
