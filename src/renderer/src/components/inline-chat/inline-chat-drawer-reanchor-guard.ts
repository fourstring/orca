import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { verifiedIndexSelectionOid } from '@/components/editor/agent-selection/inline-chat-selection-verification'
import type { AppState } from '@/store/types'
import type { Translate } from '@/i18n/use-translate'
import { displayIpcErrorMessage } from '@/runtime/errors/ipc-error'
import type { InlineChatReanchorRequest } from '@/runtime/inline-chat/inline-chat-rpc-client'
import {
  buildInlineChatFileResolutionKey,
  sameSectionOwner,
  serializeInlineChatViewTargetKey
} from '@/store/slices/inline-chat/inline-chat-store-keys'
import type {
  InlineChatAnchorRect,
  InlineChatFloatingWindowState,
  InlineChatSurfaceKind,
  OpenInlineChatFloatingWindowInput,
  ResolveInlineChatFileInput
} from '@/store/slices/inline-chat/inline-chat-store-types'
import type {
  InlineChatDrawerAnchorItem,
  InlineChatDrawerActionsParams
} from './inline-chat-drawer-types'
import {
  buildInlineChatRevealAnchorRequest,
  pickPreferredInlineChatThreadForAnchor,
  revealOrdinaryEditorInlineChatAnchor,
  type InlineChatRevealAnchorHandler,
  type InlineChatRevealAnchorRequest
} from './inline-chat-reveal-contract'
import {
  revealInlineChatAnchorViaRegisteredSurface,
  type VerifiedInlineChatSelectionTarget
} from './inline-chat-surface-registry'
import { extractInlineChatActionError } from './inline-chat-floating-fork-mutation'

const DELETE_REFUSED_REASONS = new Set<string>(['unavailable', 'group', 'home', 'workers'])

export function isInlineChatDrawerDeleteRefusalError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null) {
    const outcome = 'outcome' in error ? error.outcome : undefined
    if (outcome === 'refused') {
      return true
    }
    const reason = 'reason' in error ? error.reason : undefined
    if (typeof reason === 'string' && DELETE_REFUSED_REASONS.has(reason.trim().toLowerCase())) {
      return true
    }
  }
  const message = extractInlineChatActionError(error)
  if (!message) {
    return false
  }
  const normalized = message.trim().toLowerCase()
  return (
    DELETE_REFUSED_REASONS.has(normalized) ||
    normalized.includes('active turn') ||
    (normalized.includes('delete') && normalized.includes('refused'))
  )
}

/**
 * Neutral localized deletion refusal message: refuses can stem from unavailable runtime, group,
 * home, or worker constraints, so avoid asserting an unverified active turn or wait promise.
 */
export function formatInlineChatDrawerDeleteRefusal(t: Translate): string {
  return t(
    'auto.components.right.sidebar.AiVaultPanel.sessionDeleteFailed',
    "Couldn't delete the session"
  )
}

export function formatInlineChatDrawerDeleteError(error: unknown, t: Translate): string {
  if (isInlineChatDrawerDeleteRefusalError(error)) {
    return formatInlineChatDrawerDeleteRefusal(t)
  }
  const message = extractInlineChatActionError(error)
  if (message) {
    return displayIpcErrorMessage(message, t) ?? message
  }
  return formatInlineChatDrawerDeleteRefusal(t)
}

export type VerifiedDrawerReanchorPayload = {
  readonly hostId: ExecutionHostId
  readonly resolutionKey: string
  readonly params: InlineChatReanchorRequest
}

export function buildVerifiedDrawerReanchorPayload(
  args: InlineChatDrawerActionsParams & {
    readonly state: AppState
    readonly anchorId: string
    readonly captured: VerifiedInlineChatSelectionTarget | null
  }
): VerifiedDrawerReanchorPayload | null {
  const {
    anchorId,
    captured,
    hostId,
    normalizedWorktree,
    fileId,
    primaryRequest,
    originalRequest,
    primaryViewTargetKey,
    originalViewTargetKey,
    normalizedWorkingTreeOldPath,
    normalizedOriginalWorkingTreeOldPath,
    includeOtherBranches,
    isUnifiedDiff,
    primaryTargetStale = false,
    originalTargetStale = false,
    primaryTargetLoadFailed = false,
    originalTargetLoadFailed = false
  } = args

  if (!captured) {
    return null
  }
  const isOriginalSelection = captured.eligible.isDiffOriginalSide
  if (
    isOriginalSelection
      ? originalTargetStale || originalTargetLoadFailed
      : primaryTargetStale || primaryTargetLoadFailed
  ) {
    return null
  }
  const capturedViewTargetKey = serializeInlineChatViewTargetKey(captured.eligible.viewTarget)
  const targetMatches = isOriginalSelection
    ? originalRequest !== null &&
      !isUnifiedDiff &&
      capturedViewTargetKey === originalViewTargetKey &&
      (captured.eligible.filePath === originalRequest.filePath ||
        captured.eligible.filePath === primaryRequest.filePath)
    : capturedViewTargetKey === primaryViewTargetKey &&
      captured.eligible.filePath === primaryRequest.filePath

  const ownerMatches =
    targetMatches &&
    captured.eligible.hostId === hostId &&
    captured.eligible.worktree === normalizedWorktree &&
    (fileId === null || captured.eligible.fileId === fileId) &&
    captured.eligible.capabilities?.supported !== false

  if (!ownerMatches) {
    return null
  }

  const index = captured.eligible.viewTarget.kind === 'index'
  const expectedIndexOid = index
    ? verifiedIndexSelectionOid(args.state, captured.eligible, args.viewStateId ?? fileId)
    : null
  if (
    index &&
    (!expectedIndexOid ||
      fileId !== captured.eligible.fileId ||
      args.worktreeId !== captured.eligible.worktreeId ||
      !sameSectionOwner(args.section, captured.eligible.section) ||
      args.sectionKey !== (captured.eligible.section?.key ?? null) ||
      captured.selection.relativePath !== captured.eligible.filePath ||
      (args.absoluteFilePath && args.absoluteFilePath !== captured.eligible.openFile?.filePath))
  ) {
    return null
  }

  const matchedOldPath =
    isOriginalSelection && originalRequest !== null
      ? normalizedOriginalWorkingTreeOldPath
      : normalizedWorkingTreeOldPath

  const resolutionKey = buildInlineChatFileResolutionKey({
    hostId: captured.eligible.hostId,
    worktree: captured.eligible.worktree,
    filePath: captured.eligible.filePath,
    viewTarget: captured.eligible.viewTarget,
    ...(matchedOldPath ? { workingTreeOldPath: matchedOldPath } : {}),
    includeNonAncestorUnanchored: includeOtherBranches
  })

  return {
    hostId: captured.eligible.hostId,
    resolutionKey,
    params: {
      worktree: captured.eligible.worktree,
      anchorId,
      ...(expectedIndexOid ? { expectedIndexOid } : {}),
      filePath: captured.eligible.filePath,
      viewTarget: captured.eligible.viewTarget,
      range: captured.selection.range,
      selectedRawText: captured.selection.selectedRawText,
      selectedVisibleText: captured.selection.selectedVisibleText,
      visibleTextOccurrence: captured.selection.visibleTextOccurrence,
      mdBlockStartLine: captured.selection.mdBlockStartLine,
      mdBlockEndLine: captured.selection.mdBlockEndLine,
      ...(captured.dirtyBuffer ? { dirtyBuffer: captured.dirtyBuffer } : {})
    }
  }
}

export function buildDrawerOpenAnchorDispatch(args: {
  readonly section?: OpenInlineChatFloatingWindowInput['section']
  readonly item: InlineChatDrawerAnchorItem
  readonly anchorRect: InlineChatAnchorRect | null
  readonly floatingWindow: InlineChatFloatingWindowState | null
  readonly hostId: ExecutionHostId
  readonly normalizedWorktree: string
  readonly worktreeId: string
  readonly fileId: string | null
  readonly viewStateId: string | null
  readonly absoluteFilePath: string | null
  readonly sectionKey: string | null
  readonly primaryRequest: ResolveInlineChatFileInput
  readonly originalRequest: ResolveInlineChatFileInput | null
  readonly primaryKey: string
  readonly originalKey: string | null
  readonly primarySurfaceKind: InlineChatSurfaceKind
  readonly originalSurfaceKind: InlineChatSurfaceKind
  readonly isLargeDiffLimited: boolean
  readonly isDiffLimitUnknown?: boolean
  readonly primaryTargetLoadFailed?: boolean
  readonly originalTargetLoadFailed?: boolean
  readonly primaryAwaitingInitialBody?: boolean
}): {
  readonly openInput: OpenInlineChatFloatingWindowInput & { readonly historyOnly?: boolean }
  readonly revealRequest: InlineChatRevealAnchorRequest | null
} | null {
  const { item, anchorRect, floatingWindow, hostId, originalRequest, primaryRequest } = args
  const preferredThread = pickPreferredInlineChatThreadForAnchor(
    item.anchor,
    hostId,
    floatingWindow
  )
  if (!preferredThread) {
    return null
  }
  const isOriginalSide = item.side === 'original' && originalRequest !== null
  const targetFilePath = isOriginalSide ? originalRequest.filePath : primaryRequest.filePath
  const targetViewTarget = isOriginalSide ? originalRequest.viewTarget : primaryRequest.viewTarget
  const targetResolutionKey = isOriginalSide ? args.originalKey : args.primaryKey
  const targetSurfaceKind = isOriginalSide ? args.originalSurfaceKind : args.primarySurfaceKind
  const targetLoadFailed = isOriginalSide
    ? args.originalTargetLoadFailed === true
    : args.primaryTargetLoadFailed === true
  const forceHistoryOnly =
    args.isLargeDiffLimited ||
    args.isDiffLimitUnknown === true ||
    targetLoadFailed ||
    (!isOriginalSide && args.primaryAwaitingInitialBody === true)
  return {
    openInput: {
      section: args.section,
      hostId,
      worktree: args.normalizedWorktree,
      worktreeId: args.worktreeId,
      fileId: args.fileId,
      filePath: targetFilePath,
      viewTarget: targetViewTarget,
      resolutionKey: targetResolutionKey,
      surfaceKind: targetSurfaceKind,
      anchorId: item.anchor.anchorId,
      threadId: preferredThread.threadId,
      sessionId: preferredThread.sessionId,
      anchorSnapshot: item.anchor,
      anchorRect,
      ...(forceHistoryOnly ? { historyOnly: true } : {})
    },
    revealRequest:
      !forceHistoryOnly && item.anchor.resolution.kind === 'anchored'
        ? buildInlineChatRevealAnchorRequest({
            anchor: item.anchor,
            fileId: args.fileId,
            viewStateId: args.viewStateId,
            filePath: args.absoluteFilePath,
            relativePath: targetFilePath,
            surfaceKind: targetSurfaceKind,
            viewTarget: targetViewTarget,
            side: item.side,
            sectionKey: args.sectionKey,
            expandHiddenRegions: true,
            isUnifiedOriginalOnly: item.isUnifiedOriginalOnly,
            threadId: preferredThread.threadId
          })
        : null
  }
}

export function dispatchInlineChatDrawerReveal(
  request: InlineChatRevealAnchorRequest,
  onRevealAnchor?: InlineChatRevealAnchorHandler
): void {
  if (onRevealAnchor) {
    void Promise.resolve(onRevealAnchor(request)).catch(() => undefined)
    return
  }
  void revealInlineChatAnchorViaRegisteredSurface(request)
    .then((surfaceOutcome) => {
      if (surfaceOutcome === null) {
        revealOrdinaryEditorInlineChatAnchor(request)
      }
    })
    .catch(() => {
      revealOrdinaryEditorInlineChatAnchor(request)
    })
}

export function isInlineChatDrawerMutationBlocked(p: {
  readonly isLargeDiffLimited: boolean
  readonly isDiffLimitUnknown: boolean
  readonly primaryAwaitingInitialBody: boolean
  readonly primaryTargetLoadFailed: boolean
}): boolean {
  return (
    p.isLargeDiffLimited ||
    p.isDiffLimitUnknown ||
    p.primaryAwaitingInitialBody ||
    p.primaryTargetLoadFailed
  )
}

export { buildInlineChatRevealAnchorRequest }
