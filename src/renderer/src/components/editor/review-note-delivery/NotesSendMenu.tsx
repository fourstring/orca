import { useAppStore } from '@/store/index'
import { useAppStateValue } from '@/store/retained-views/app-state-view'
import {
  readOwnedDiffComments,
  type DiffCommentOwner
} from '@/store/slices/diff-comments/diff-comment-owner'
import React, { useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react'
import { useLatchedOpen } from '@/app-shell/root-surfaces/use-latched-open'
import { recomputeOn } from '@/lib/recompute-on'
import type { AgentSendPopoverTargetMode } from '@/store/slices/ui/ui-slice-contract-core'
import { DropdownMenu } from '@/components/ui/dropdown-menu'
import type { SendNotesButtonSize } from './SendNotesButton'
import { NotesSendMenuBody } from './NotesSendMenuBody'
import { NotesSendMenuTrigger } from './NotesSendMenuTrigger'
import type { DiffCommentDeliverySnapshot } from '@/store/slices/diff-comments/create-diff-comments-slice'
import {
  diffCommentSendKey,
  holdNotesForSend,
  isNoteInFlight
} from '@/components/notes/delivery/notes-send-in-flight'
import {
  disposeNoteTargetDiscoverySession,
  getNoteDeliveryStatus,
  resolveNoteSourceRoutingMode,
  useNoteReservationView,
  type NoteSourceRoutingMode
} from '@/runtime/window-ownership/note-source'
import type { DesktopNoteMenuDelivery } from './DesktopNoteSendMenuItems'
import {
  classifyNotesScopes,
  collectUniqueScopeNotes,
  lockedDeliveryStateOfScope,
  selectDefaultScope,
  selectMenuStatusScope,
  type ClassifiedNotesScope,
  type NotesSendMenuScope
} from './notes-send-menu-scopes'
import {
  activateScopeCaptureForTargetMode,
  resolveDesktopMenuDeliveryForScope,
  resolveNotesSendDisabledReason,
  type FrozenScopeCapture
} from './notes-send-menu-capture'
import { useTranslate } from '@/i18n/use-translate'

export type { NotesSendMenuScope } from './notes-send-menu-scopes'

let menuOpenSessionCounter = 0

type SendableNotesScope<TNote extends DiffCommentDeliverySnapshot> = ClassifiedNotesScope<TNote>

type MenuSelection<TNote extends DiffCommentDeliverySnapshot> = {
  frozenCaptures: ReadonlyMap<string, FrozenScopeCapture<TNote>>
  expectsTargetMode: boolean
}

function selectMenuScope<TNote extends DiffCommentDeliverySnapshot>(
  current: MenuSelection<TNote>,
  next: MenuSelection<TNote>
): MenuSelection<TNote> {
  return current.frozenCaptures === next.frozenCaptures &&
    current.expectsTargetMode === next.expectsTargetMode
    ? current
    : next
}

export type NotesSendMenuProps<TNote> = {
  /** The copy the notes were read from; null while it is unknown, which disables Send without a message. */
  owner: DiffCommentOwner | null
  worktreeId: string
  groupId: string
  modeIdParts: readonly string[]
  scopes: readonly NotesSendMenuScope<TNote>[]
  defaultScopeId?: string
  source?: AgentSendPopoverTargetMode['source']
  targetModeLabel?: string
  triggerClassName?: string
  disabledTooltip?: string
  iconClassName?: string
  align?: 'start' | 'center' | 'end'
  /**
   * The shared "Send N notes" trigger. Count, Sending… and the opened send all come from the
   * requested scope (defaultScopeId); it is hidden when that scope has nothing to send.
   */
  batchTrigger?: { size?: SendNotesButtonSize; flush?: boolean }
  /** Rendered at the bottom of the menu, e.g. Copy and Clear. */
  menuFooter?: React.ReactNode
  // Drive exactly one mounted instance with each keyboard-open nonce.
  openRequestNonce?: number | null
  // Check expiry on the opening commit; render clocks can lag or freeze.
  openRequestExpiresAt?: number | null
  onClaimOpenRequest?: () => boolean
  onDelivered: (notes: readonly TNote[]) => void
}

export function buildNotesSendTargetModeId(modeIdParts: readonly string[]): string {
  // Length prefixes preserve target boundaries when paths or IDs contain separators.
  return `note-send:${modeIdParts.map((part) => `${part.length}:${part}`).join('|')}`
}

export function NotesSendMenu<TNote extends DiffCommentDeliverySnapshot>({
  owner,
  worktreeId,
  groupId,
  modeIdParts,
  scopes,
  defaultScopeId,
  source = 'diff-notes',
  targetModeLabel,
  triggerClassName,
  disabledTooltip,
  iconClassName = 'size-3.5',
  align = 'end',
  batchTrigger,
  menuFooter,
  openRequestNonce = null,
  openRequestExpiresAt = null,
  onClaimOpenRequest,
  onDelivered
}: NotesSendMenuProps<TNote>): React.JSX.Element | null {
  const t = useTranslate()
  const [sendMenuOpen, setSendMenuOpen] = useState(false)
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null)
  const [routingCheckTick, setRoutingCheckTick] = useState(0)
  const [{ frozenCaptures, expectsTargetMode }, dispatchSelection] = useReducer(
    selectMenuScope<TNote>,
    { frozenCaptures: new Map<string, FrozenScopeCapture<TNote>>(), expectsTargetMode: false }
  )
  const activeSessionIdRef = useRef<string | null>(null)
  const frozenCapturesRef = useRef<ReadonlyMap<string, FrozenScopeCapture<TNote>>>(frozenCaptures)
  const activeScopeIdRef = useRef<string | null>(null)
  const sendMenuMounted = useLatchedOpen(sendMenuOpen)
  const targetModeId = useMemo(() => buildNotesSendTargetModeId(modeIdParts), [modeIdParts])
  const ownsTargetMode = useAppStateValue((s) => s.agentSendPopoverTargetMode?.id === targetModeId)
  const allUniqueScopeNotes = useMemo(() => collectUniqueScopeNotes(scopes), [scopes])
  const reservationView = useNoteReservationView(owner, allUniqueScopeNotes)
  const sendableScopes = useMemo<SendableNotesScope<TNote>[]>(
    () => classifyNotesScopes(owner, scopes, reservationView),
    [owner, reservationView, scopes]
  )
  const enabledScopes = useMemo(
    () => sendableScopes.filter((scope) => scope.notes.length > 0),
    [sendableScopes]
  )
  const defaultScope = useMemo(
    () => selectDefaultScope(sendableScopes, defaultScopeId),
    [defaultScopeId, sendableScopes]
  )
  // Batch triggers never fall back to another scope: a held file must not open the all-notes send.
  const requestedScope = batchTrigger
    ? (sendableScopes.find((scope) => scope.id === defaultScopeId) ?? sendableScopes[0] ?? null)
    : null
  const requestedExisting = batchTrigger
    ? (scopes.find((scope) => scope.id === requestedScope?.id)?.notes.length ?? 0)
    : 0
  const primaryScope = batchTrigger
    ? requestedScope && requestedScope.notes.length > 0
      ? requestedScope
      : null
    : defaultScope
  const hasDeliverableNotes = batchTrigger ? primaryScope !== null : enabledScopes.length > 0
  const statusScope = useMemo(
    () => selectMenuStatusScope(sendableScopes, defaultScopeId),
    [defaultScopeId, sendableScopes]
  )
  const lockedDeliveryState =
    primaryScope !== null ? undefined : lockedDeliveryStateOfScope(statusScope)
  const canOpenMenu = hasDeliverableNotes || lockedDeliveryState === 'unconfirmed'
  // Notes only on their way to an agent are not sent yet.
  const disabledReason = resolveNotesSendDisabledReason({
    owner,
    lockedDeliveryState,
    scopes,
    disabledTooltip,
    t
  })
  const routingMode = useMemo<NoteSourceRoutingMode | null>(
    () =>
      recomputeOn([sendMenuOpen, routingCheckTick], () =>
        owner && source === 'diff-notes' ? resolveNoteSourceRoutingMode(owner) : null
      ),
    [owner, source, sendMenuOpen, routingCheckTick]
  )

  const markDelivered = useCallback(
    (notes: readonly TNote[]) => {
      onDelivered(notes)
    },
    [onDelivered]
  )
  const holdInFlight = useCallback(
    (notes: readonly TNote[]) => (delivered: Promise<unknown>) =>
      holdNotesForSend(
        owner ? notes.map((note) => diffCommentSendKey(owner, note)) : [],
        delivered,
        () => markDelivered(notes)
      ),
    [markDelivered, owner]
  )

  const canSendNotes = useCallback(
    (notes: readonly TNote[]) => () => {
      if (!owner || notes.length === 0) {
        return false
      }
      const current = readOwnedDiffComments(useAppStore.getState(), owner)
      const pendingKeys = new Set(
        current?.filter((note) => !note.sentAt).map((note) => diffCommentSendKey(owner, note))
      )
      return notes.every((note) => {
        const key = diffCommentSendKey(owner, note)
        return (
          pendingKeys.has(key) &&
          !isNoteInFlight(key) &&
          getNoteDeliveryStatus(owner, note) === null
        )
      })
    },
    [owner]
  )

  const activateScope = useCallback(
    (
      scope: SendableNotesScope<TNote>,
      options: { readonly sessionId?: string | null; readonly forceRecapture?: boolean } = {}
    ) => {
      const result = activateScopeCaptureForTargetMode({
        scope,
        frozenCaptures: frozenCapturesRef.current,
        forceRecapture: options.forceRecapture,
        owner,
        worktreeId,
        targetModeId,
        source,
        targetModeLabel,
        sessionId: options.sessionId ?? activeSessionIdRef.current,
        canSendNotes,
        markDelivered,
        holdInFlight
      })
      activeScopeIdRef.current = result.activeScopeId
      frozenCapturesRef.current = result.frozenCaptures
      dispatchSelection(result)
    },
    [
      canSendNotes,
      holdInFlight,
      markDelivered,
      owner,
      source,
      targetModeId,
      targetModeLabel,
      worktreeId
    ]
  )

  const handleOpenChange = useCallback(
    (open: boolean) => {
      setSendMenuOpen(open)
      if (open) {
        const empty = new Map<string, FrozenScopeCapture<TNote>>()
        frozenCapturesRef.current = empty
        activeScopeIdRef.current = null
        menuOpenSessionCounter += 1
        const nextSessionId = `${targetModeId}:${menuOpenSessionCounter}`
        activeSessionIdRef.current = nextSessionId
        setActiveSessionId(nextSessionId)
        setRoutingCheckTick((value) => value + 1)
        if (primaryScope) {
          activateScope(primaryScope, { sessionId: nextSessionId, forceRecapture: true })
        } else {
          dispatchSelection({ frozenCaptures: empty, expectsTargetMode: false })
        }
      } else {
        const previousSessionId = activeSessionIdRef.current
        activeSessionIdRef.current = null
        activeScopeIdRef.current = null
        const empty = new Map<string, FrozenScopeCapture<TNote>>()
        frozenCapturesRef.current = empty
        setActiveSessionId(null)
        dispatchSelection({ frozenCaptures: empty, expectsTargetMode: false })
        if (previousSessionId) {
          disposeNoteTargetDiscoverySession(previousSessionId)
        }
        useAppStore.getState().closeAgentSendPopoverTargetMode(targetModeId)
      }
    },
    [primaryScope, activateScope, targetModeId]
  )

  const effectiveSendMenuOpen = sendMenuOpen && (!expectsTargetMode || ownsTargetMode)
  if (sendMenuOpen && expectsTargetMode && !ownsTargetMode) {
    // Clear stale local open state before painting another target’s menu.
    setSendMenuOpen(false)
  }

  useEffect(
    () => () => {
      if (activeSessionIdRef.current) {
        disposeNoteTargetDiscoverySession(activeSessionIdRef.current)
        activeSessionIdRef.current = null
      }
      useAppStore.getState().closeAgentSendPopoverTargetMode(targetModeId)
    },
    [targetModeId]
  )

  useEffect(() => {
    if (
      effectiveSendMenuOpen &&
      !expectsTargetMode &&
      primaryScope &&
      !frozenCapturesRef.current.has(primaryScope.id) &&
      activeSessionIdRef.current
    ) {
      activateScope(primaryScope, {
        sessionId: activeSessionIdRef.current,
        forceRecapture: true
      })
    }
  }, [effectiveSendMenuOpen, expectsTargetMode, activateScope, primaryScope])

  const batchHidden = Boolean(batchTrigger) && (!owner || requestedExisting === 0)
  useEffect(() => {
    // A send primed before the last note went away must not stay pickable from the sidebar.
    if (batchHidden) {
      useAppStore.getState().closeAgentSendPopoverTargetMode(targetModeId)
    }
  }, [batchHidden, targetModeId])

  useEffect(() => {
    if (openRequestNonce == null || !onClaimOpenRequest) {
      return
    }
    let cancelled = false
    // Let mount effects settle so Strict Mode replay cannot dismiss a newly opened picker.
    queueMicrotask(() => {
      if (cancelled || !onClaimOpenRequest()) {
        return
      }
      // Consume even expired or undeliverable requests so a later mount cannot reopen them.
      const expired = openRequestExpiresAt != null && Date.now() >= openRequestExpiresAt
      if (!expired && canOpenMenu) {
        handleOpenChange(true)
      }
    })
    return () => {
      cancelled = true
    }
  }, [openRequestNonce, openRequestExpiresAt, canOpenMenu, handleOpenChange, onClaimOpenRequest])

  const desktopDeliveryForScope = (
    scope: SendableNotesScope<TNote> | null
  ): DesktopNoteMenuDelivery | undefined =>
    resolveDesktopMenuDeliveryForScope({
      owner,
      source,
      routingMode,
      activeSessionId,
      scope,
      frozenCapture: scope ? frozenCaptures.get(scope.id) : undefined,
      onRetryUnavailable: () => {
        setRoutingCheckTick((value) => value + 1)
        if (primaryScope && activeSessionIdRef.current) {
          activateScope(primaryScope, {
            sessionId: activeSessionIdRef.current,
            forceRecapture: false
          })
        }
      }
    })

  // Unknown owner: whether the notes are held cannot be told yet, so show nothing.
  if (batchHidden) {
    return null
  }

  const menuStatusScope = statusScope ?? sendableScopes[0] ?? null

  return (
    <DropdownMenu modal={false} open={effectiveSendMenuOpen} onOpenChange={handleOpenChange}>
      <NotesSendMenuTrigger
        batchTrigger={batchTrigger}
        requestedCount={requestedScope?.notes.length ?? 0}
        hasDeliverableNotes={hasDeliverableNotes}
        lockedDeliveryState={lockedDeliveryState}
        canOpenMenu={canOpenMenu}
        disabledReason={disabledReason}
        triggerClassName={triggerClassName}
        iconClassName={iconClassName}
      />
      {sendMenuMounted ? (
        <NotesSendMenuBody
          align={align}
          owner={owner}
          worktreeId={worktreeId}
          groupId={groupId}
          sendableScopes={sendableScopes}
          defaultScope={defaultScope}
          frozenCaptures={frozenCaptures}
          menuStatusScope={menuStatusScope}
          hasDeliverableNotes={hasDeliverableNotes}
          routingMode={routingMode}
          menuFooter={menuFooter}
          onOpenScopeTargetMode={(scope) =>
            activateScope(scope, { forceRecapture: activeScopeIdRef.current !== scope.id })
          }
          canSendNotes={canSendNotes}
          markDelivered={markDelivered}
          holdInFlight={holdInFlight}
          desktopDeliveryForScope={desktopDeliveryForScope}
        />
      ) : null}
    </DropdownMenu>
  )
}
