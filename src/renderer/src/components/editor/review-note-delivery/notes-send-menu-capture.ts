import type { DiffCommentDeliverySnapshot } from '@/store/slices/diff-comments/create-diff-comments-slice'
import type { DiffCommentOwner } from '@/store/slices/diff-comments/diff-comment-owner'
import { useAppStore } from '@/store/index'
import type { AgentSendPopoverTargetMode } from '@/store/slices/ui/ui-slice-contract-core'
import type { Translate } from '@/i18n/use-translate'
import type {
  CaptureNoteBatchFailureReason,
  CapturedNoteBatch,
  NoteSourceRoutingMode
} from '@/runtime/window-ownership/note-source'
import { resolveNoteSourceRoutingMode } from '@/runtime/window-ownership/note-source'
import type { NoteReservationState } from '../../../../../shared/window-ownership/window-note-reservation'
import type { DesktopNoteMenuDelivery } from './DesktopNoteSendMenuItems'
import type { ClassifiedNotesScope, NotesSendMenuScope } from './notes-send-menu-scopes'

/** Fixed per-open-instance snapshot for one selected scope; immune to live shrinking or replacement. */
export type FrozenScopeCapture<TNote extends DiffCommentDeliverySnapshot> = {
  readonly scopeId: string
  readonly label: string
  readonly notes: readonly TNote[]
  readonly prompt: string
  readonly batch: CapturedNoteBatch | null
  readonly captureError?: CaptureNoteBatchFailureReason
}

export function createFrozenScopeCapture<TNote extends DiffCommentDeliverySnapshot>(
  scope: ClassifiedNotesScope<TNote>
): FrozenScopeCapture<TNote> {
  const notes = Object.freeze([...scope.notes])
  return Object.freeze({
    scopeId: scope.id,
    label: scope.label,
    notes,
    prompt: notes.length > 0 ? scope.formatPrompt(notes) : '',
    batch: scope.capturedBatch,
    ...(scope.captureError ? { captureError: scope.captureError } : {})
  })
}

export type ScopeActivationResolution<TNote extends DiffCommentDeliverySnapshot> =
  | {
      readonly kind: 'activate'
      readonly captured: FrozenScopeCapture<TNote>
      readonly isNewCapture: boolean
    }
  | { readonly kind: 'revoke' }

export function resolveScopeActivationCapture<TNote extends DiffCommentDeliverySnapshot>(args: {
  readonly scope: ClassifiedNotesScope<TNote>
  readonly existing: FrozenScopeCapture<TNote> | undefined
  readonly forceRecapture?: boolean
}): ScopeActivationResolution<TNote> {
  const { scope, existing, forceRecapture } = args
  if (scope.notes.length === 0) {
    // Re-bind an existing open-instance capture (which fails pre-send verification) so switching
    // back to a newly locked scope never leaves the previous scope armed; revoke if never captured.
    if (existing && existing.notes.length > 0) {
      return { kind: 'activate', captured: existing, isNewCapture: false }
    }
    return { kind: 'revoke' }
  }
  if (existing && !forceRecapture) {
    return { kind: 'activate', captured: existing, isNewCapture: false }
  }
  return {
    kind: 'activate',
    captured: createFrozenScopeCapture(scope),
    isNewCapture: true
  }
}

export function activateScopeCaptureForTargetMode<TNote extends DiffCommentDeliverySnapshot>(args: {
  readonly scope: ClassifiedNotesScope<TNote>
  readonly frozenCaptures: ReadonlyMap<string, FrozenScopeCapture<TNote>>
  readonly forceRecapture?: boolean
  readonly owner: DiffCommentOwner | null
  readonly worktreeId: string
  readonly targetModeId: string
  readonly source: AgentSendPopoverTargetMode['source']
  readonly targetModeLabel?: string
  readonly sessionId: string | null
  readonly canSendNotes: (notes: readonly TNote[]) => () => boolean
  readonly markDelivered: (notes: readonly TNote[]) => void
  readonly holdInFlight: (notes: readonly TNote[]) => (delivered: Promise<unknown>) => void
}): {
  readonly activeScopeId: string
  readonly frozenCaptures: ReadonlyMap<string, FrozenScopeCapture<TNote>>
  readonly expectsTargetMode: boolean
} {
  const resolution = resolveScopeActivationCapture({
    scope: args.scope,
    existing: args.frozenCaptures.get(args.scope.id),
    forceRecapture: args.forceRecapture
  })
  if (resolution.kind === 'revoke') {
    useAppStore.getState().closeAgentSendPopoverTargetMode(args.targetModeId)
    return {
      activeScopeId: args.scope.id,
      frozenCaptures: args.frozenCaptures,
      expectsTargetMode: false
    }
  }
  let nextCaptures = args.frozenCaptures
  if (resolution.isNewCapture) {
    const updated = new Map(args.frozenCaptures)
    updated.set(args.scope.id, resolution.captured)
    nextCaptures = updated
  }
  const expectsTargetMode = openTargetModeForFrozenCapture({
    owner: args.owner,
    worktreeId: args.worktreeId,
    targetModeId: args.targetModeId,
    source: args.source,
    targetModeLabel: args.targetModeLabel,
    sessionId: args.sessionId,
    captured: resolution.captured,
    canSendNotes: args.canSendNotes,
    markDelivered: args.markDelivered,
    holdInFlight: args.holdInFlight
  })
  return {
    activeScopeId: args.scope.id,
    frozenCaptures: nextCaptures,
    expectsTargetMode
  }
}

export function resolveDesktopMenuDeliveryForScope<
  TNote extends DiffCommentDeliverySnapshot
>(args: {
  readonly owner: DiffCommentOwner | null
  readonly source: AgentSendPopoverTargetMode['source']
  readonly routingMode: NoteSourceRoutingMode | null
  readonly activeSessionId: string | null
  readonly scope: ClassifiedNotesScope<TNote> | null
  readonly frozenCapture: FrozenScopeCapture<TNote> | undefined
  readonly onRetryUnavailable: () => void
}): DesktopNoteMenuDelivery | undefined {
  const { owner, source, routingMode, activeSessionId, scope, frozenCapture, onRetryUnavailable } =
    args
  if (!owner || source !== 'diff-notes' || !routingMode || routingMode.mode === 'single-window') {
    return undefined
  }
  if (routingMode.mode === 'desktop-unavailable') {
    return {
      kind: 'unavailable',
      owner,
      reason: routingMode.reason,
      onRetry: onRetryUnavailable
    }
  }
  const batch = frozenCapture ? frozenCapture.batch : (scope?.capturedBatch ?? null)
  const captureError = frozenCapture ? frozenCapture.captureError : scope?.captureError
  if (!batch) {
    return captureError ? { kind: 'batch_error', owner, reason: captureError } : undefined
  }
  if (!activeSessionId) {
    return undefined
  }
  return {
    kind: 'active',
    sessionId: activeSessionId,
    owner,
    display: routingMode.display,
    batch
  }
}

export function resolveNotesSendDisabledReason<TNote>(args: {
  readonly owner: DiffCommentOwner | null
  readonly lockedDeliveryState?: NoteReservationState
  readonly scopes: readonly NotesSendMenuScope<TNote>[]
  readonly disabledTooltip?: string
  readonly t: Translate
}): string | undefined {
  const { owner, lockedDeliveryState, scopes, disabledTooltip, t } = args
  if (!owner) {
    return undefined
  }
  if (lockedDeliveryState === 'unconfirmed') {
    return t(
      'components.notes.sendButton.needsCheckTooltip',
      'Delivery unconfirmed — open to check or unlock'
    )
  }
  if (lockedDeliveryState === 'pending_cleanup') {
    return t(
      'components.notes.sendButton.deliveredPendingTooltip',
      'Notes delivered, awaiting removal'
    )
  }
  if (scopes.some((scope) => scope.notes.length > 0)) {
    return t('components.native-chat.question.sending', 'Sending…')
  }
  return disabledTooltip ?? t('auto.components.editor.NotesSendMenu.allNotesSent', 'All notes sent')
}

/** Open sidebar target mode for a frozen scope capture; returns true iff target mode was opened. */
export function openTargetModeForFrozenCapture<TNote extends DiffCommentDeliverySnapshot>(args: {
  readonly owner: DiffCommentOwner | null
  readonly worktreeId: string
  readonly targetModeId: string
  readonly source: AgentSendPopoverTargetMode['source']
  readonly targetModeLabel?: string
  readonly sessionId: string | null
  readonly captured: FrozenScopeCapture<TNote>
  readonly canSendNotes: (notes: readonly TNote[]) => () => boolean
  readonly markDelivered: (notes: readonly TNote[]) => void
  readonly holdInFlight: (notes: readonly TNote[]) => (delivered: Promise<unknown>) => void
}): boolean {
  const {
    owner,
    worktreeId,
    targetModeId,
    source,
    targetModeLabel,
    sessionId,
    captured,
    canSendNotes,
    markDelivered,
    holdInFlight
  } = args
  const latestRouting =
    owner && source === 'diff-notes' ? resolveNoteSourceRoutingMode(owner) : null
  if (latestRouting?.mode === 'desktop-unavailable') {
    useAppStore.getState().closeAgentSendPopoverTargetMode(targetModeId)
    return false
  }
  if (latestRouting?.mode === 'desktop-multi-window') {
    if (!captured.batch || !sessionId || !owner) {
      // Oversized or uncapturable desktop batches MUST NOT fall back to legacy send bypassing reservations.
      useAppStore.getState().closeAgentSendPopoverTargetMode(targetModeId)
      return false
    }
    useAppStore.getState().openAgentSendPopoverTargetMode({
      id: targetModeId,
      worktreeId,
      source,
      prompt: captured.prompt,
      label: targetModeLabel ?? captured.label,
      launchSource: 'notes_send',
      canSendPrompt: canSendNotes(captured.notes),
      onPromptDelivered: () => markDelivered(captured.notes),
      onPromptHandedOff: holdInFlight(captured.notes),
      noteDelivery: {
        sessionId,
        owner,
        ownerKey: latestRouting.ownerKey,
        display: latestRouting.display,
        batch: captured.batch
      }
    })
    return true
  }
  useAppStore.getState().openAgentSendPopoverTargetMode({
    id: targetModeId,
    worktreeId,
    source,
    prompt: captured.prompt,
    label: targetModeLabel ?? captured.label,
    launchSource: 'notes_send',
    canSendPrompt: canSendNotes(captured.notes),
    onPromptDelivered: () => markDelivered(captured.notes),
    onPromptHandedOff: holdInFlight(captured.notes)
  })
  return true
}
