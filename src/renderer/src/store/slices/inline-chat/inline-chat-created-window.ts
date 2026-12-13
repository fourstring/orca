import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type {
  InlineChatCreateResult,
  ResolvedInlineAnchor
} from '../../../../../shared/inline-chat/inline-chat-types'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import type { InlineChatCreateRequest } from '@/runtime/inline-chat/inline-chat-rpc-client'
import {
  areInlineChatRangesEqual,
  areInlineChatViewTargetsEqual
} from './inline-chat-state-equality'
import { normalizeInlineChatFileKeyPath } from './inline-chat-store-keys'
import { appendInlineChatRecovery } from './inline-chat-composer-images'
import { boundedInlineChatSlots } from './inline-chat-composer-lifetime'
import { parkInlineChatThread, retargetInlineChatThread } from './inline-chat-thread-owner'
import { insertThreadIntoWindow } from './inline-chat-window-sync'
import type {
  InlineChatCreateMutationOptions,
  InlineChatComposerState,
  InlineChatFloatingDraftWindowState,
  InlineChatFloatingWindowState,
  InlineChatFloatingThreadWindowState,
  InlineChatSlice
} from './inline-chat-store-types'

type Draft = Omit<InlineChatFloatingDraftWindowState, 'fileId'>

export function resolveInlineChatCreation(
  state: Pick<
    InlineChatSlice,
    'inlineChatFloatingWindow' | 'inlineChatHiddenByFileId' | 'inlineChatFileResolutions'
  >,
  reply: InlineChatCreateResult,
  hostId: ExecutionHostId,
  worktree: string,
  params: InlineChatCreateRequest,
  options: InlineChatCreateMutationOptions
) {
  const windows = [state.inlineChatFloatingWindow, ...Object.values(state.inlineChatHiddenByFileId)]
  for (const win of windows) {
    const draft = win?.mode === 'draft' ? win : win?.parkedDraft
    if (!win || !draft || !matchesCreatedDraft(draft, hostId, worktree, params, options)) {
      continue
    }
    const previousAnchor = 'anchorId' in params ? params.anchorId : null
    const moved = previousAnchor !== draft.existingAnchorId
    const changedView =
      options.resolutionKey !== undefined && options.resolutionKey !== draft.resolutionKey
    const entry = draft.resolutionKey && state.inlineChatFileResolutions[draft.resolutionKey]
    const request =
      entry &&
      entry.request.hostId === hostId &&
      entry.request.worktree === worktree &&
      entry.request.filePath === draft.filePath &&
      areInlineChatViewTargetsEqual(entry.request.viewTarget, draft.viewTarget)
        ? entry.request
        : undefined
    const resolved = request && entry ? entry.result : null
    const snapshots: (ResolvedInlineAnchor | null)[] = [
      ...(resolved?.anchored ?? []),
      ...(resolved?.unanchored ?? [])
    ]
    const owners =
      win.mode === 'thread' ? [win, ...(win.parkedComposers ?? [])] : (win.parkedComposers ?? [])
    for (const owner of owners) {
      if (
        owner.filePath === draft.filePath &&
        areInlineChatViewTargetsEqual(owner.viewTarget, draft.viewTarget)
      ) {
        snapshots.push(owner.anchorSnapshot)
      }
    }
    for (const anchor of snapshots) {
      if (
        !anchor ||
        (moved &&
          (draft.existingAnchorId
            ? anchor.anchorId !== draft.existingAnchorId
            : anchor.anchorId === previousAnchor))
      ) {
        continue
      }
      const thread = anchor.threads.find(
        (item) =>
          item.anchorId === anchor.anchorId &&
          item.threadId === reply.thread.threadId &&
          item.sessionId === reply.thread.sessionId
      )
      if (thread) {
        return { result: { anchor, thread }, request }
      }
    }
    return {
      result:
        changedView || (moved && draft.existingAnchorId !== reply.anchor.anchorId) ? null : reply,
      request: request ?? {
        hostId,
        worktree,
        filePath: draft.filePath,
        viewTarget: draft.viewTarget
      }
    }
  }
  return null
}

function reconcilePublishedInput(
  first: InlineChatComposerState,
  later: InlineChatComposerState
): InlineChatComposerState {
  const { text, paths, uploadedPaths } = first
  const unsent = { text, paths, uploadedPaths, error: getInlineChatCopy().attachmentNotSent }
  const attempt = later.attempt
  if (attempt?.pending) {
    const recovered = attempt.recovered
      ? appendInlineChatRecovery(unsent, attempt.recovered)
      : unsent
    return { ...later, attempt: { ...attempt, recovered } }
  }
  return {
    ...later,
    ...appendInlineChatRecovery(unsent, later),
    attempt: undefined,
    selection: undefined,
    error: unsent.error
  }
}

export function settleCreatedInlineChat(
  win: InlineChatFloatingWindowState,
  result: InlineChatCreateResult | null,
  hostId: ExecutionHostId,
  worktree: string,
  params: InlineChatCreateRequest,
  options: InlineChatCreateMutationOptions
): InlineChatFloatingWindowState {
  const draft = win.mode === 'draft' ? win : win.parkedDraft
  if (!draft || !matchesCreatedDraft(draft, hostId, worktree, params, options)) {
    return win
  }
  if (!result) {
    const current = draft.composer
    const composer =
      !params.firstMessage && current?.attempt
        ? {
            ...current,
            attempt: {
              ...current.attempt,
              pending: false,
              error: getInlineChatCopy().attachmentNotSent
            }
          }
        : undefined
    return win.mode === 'draft'
      ? { ...win, composer }
      : { ...win, parkedDraft: composer ? { ...draft, composer } : undefined }
  }
  const composer = params.firstMessage ? undefined : draft.composer
  const created = createdThreadWindow(
    draft,
    result,
    draft.resolutionKey ?? options.resolutionKey,
    composer
  )
  const slots = win.parkedComposers ?? []
  const matches = (item: { sessionId: string; threadId: string }) =>
    item.sessionId === created.sessionId && item.threadId === created.threadId
  const active = win.mode === 'thread' && matches(win)
  const previous = active ? parkInlineChatThread(win) : slots.find(matches)
  const published =
    previous && previous.anchorId !== created.anchorId
      ? retargetInlineChatThread(
          previous,
          previous.anchorId,
          created.anchorId,
          result.anchor,
          created
        )
      : previous
  const owner =
    published && (!composer || published.composer)
      ? {
          ...published,
          composer:
            composer && published.composer && published.composerId !== draft.composerId
              ? reconcilePublishedInput(composer, published.composer)
              : published.composer
        }
      : parkInlineChatThread(created)
  const others = slots.filter((item) => !matches(item))
  if (win.mode === 'draft') {
    return {
      ...created,
      ...owner,
      fileId: win.fileId,
      parkedComposers: others
    }
  }
  const next =
    active && published
      ? { ...win, ...published }
      : (insertThreadIntoWindow(win, hostId, result.thread) ?? win)
  if (next.mode !== 'thread') {
    return win
  }
  if (active && owner) {
    return {
      ...next,
      composerId: owner.composerId,
      composer: owner.composer,
      parkedComposers: others,
      parkedDraft: undefined
    }
  }
  if (owner && (published || composer)) {
    others.push(owner)
  }
  return { ...next, parkedComposers: boundedInlineChatSlots(others), parkedDraft: undefined }
}

export function matchesCreatedDraft(
  draft: Draft,
  hostId: ExecutionHostId,
  normalizedWorktree: string,
  params: InlineChatCreateRequest,
  options: InlineChatCreateMutationOptions
): boolean {
  if (draft.hostId !== hostId || draft.worktree !== normalizedWorktree || options.signal?.aborted) {
    return false
  }
  if (options.draftId !== undefined) {
    const attempt = draft.composer?.attempt
    return (
      draft.draftId === options.draftId &&
      (options.composerId === undefined ||
        (draft.composerId === options.composerId && attempt?.pending === true)) &&
      (!attempt ||
        (attempt.clientOperationId === params.clientOperationId &&
          (!params.firstMessage ||
            params.firstMessage.clientMessageId === attempt.clientMessageId)))
    )
  }
  if ('anchorId' in params) {
    return draft.existingAnchorId === params.anchorId
  }
  return (
    draft.existingAnchorId === null &&
    draft.filePath === normalizeInlineChatFileKeyPath(params.filePath) &&
    areInlineChatRangesEqual(draft.range, params.range) &&
    areInlineChatViewTargetsEqual(draft.viewTarget, params.viewTarget)
  )
}

export function createdThreadWindow(
  draft: Draft,
  result: InlineChatCreateResult,
  resolutionKey: string | null | undefined,
  composer?: Draft['composer']
): Omit<InlineChatFloatingThreadWindowState, 'fileId'> {
  return {
    mode: 'thread',
    hostId: draft.hostId,
    worktree: draft.worktree,
    rememberedOwner: draft.rememberedOwner,
    composerId: draft.composerId,
    parkedComposers: draft.parkedComposers,
    composer,
    worktreeId: draft.worktreeId,
    filePath: draft.filePath,
    viewTarget: draft.viewTarget,
    resolutionKey: resolutionKey ?? draft.resolutionKey,
    surfaceKind: draft.surfaceKind,
    anchorId: result.anchor.anchorId,
    threadId: result.thread.threadId,
    sessionId: result.thread.sessionId,
    anchorSnapshot: result.anchor,
    anchorRect: draft.anchorRect
  }
}
