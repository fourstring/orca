import { toRemoteRuntimePtyId } from '../../../../../shared/remote-runtime/remote-runtime-pty-id'
import { hasRuntimeRpcErrorCode } from '../../../../../shared/remote-runtime/rpc/runtime-rpc-error-code'
import type { RuntimeTerminalSummaryWithoutPreview } from '../../../../../shared/terminal/runtime/runtime-terminal-contracts'
import type {
  WindowDelivery,
  WindowReply,
  WindowReplyRefusal,
  WindowRequest
} from '../../../../../shared/window-ownership/window-request'
import { makePaneKey } from '../../../../../shared/workspace-layout/stable-pane-id'
import { terminalPaneSendRefusal } from '@/lib/agent-session/messaging/running-agent-targets'
import { sendPromptWithGuardedPasteAndEnter } from '@/lib/agent-session/messaging/terminal/active-agent-note-send-delivery'
import {
  classifyActiveAgentNotesSendOutcome,
  type ActiveAgentNotesSendResult
} from '@/lib/agent-session/messaging/terminal/active-agent-note-send-result'
import { findActiveRuntimeTerminal } from '@/lib/agent-session/messaging/terminal/active-agent-note-target'
import { createGuardedHostChangedError } from '@/lib/agent-session/messaging/terminal/active-agent-terminal-host-binding'
import { isRuntimeTimeout } from '@/lib/agent-session/messaging/terminal/active-agent-terminal-send-readiness'
import type { RuntimeEnvironmentRegistration } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { captureRuntimeTargetPairing } from '@/runtime/rpc/environment-revisions/runtime-target-pairing'
import { useAppStore } from '@/store/index'
import { verifyUnsentDiffComments } from '@/store/slices/diff-comments/diff-comment-delivery-cleanup'
import {
  buildGuardedTerminalHostBinding,
  hasVerifiedIncarnationGuardCapability,
  mapTerminalNotExecutedStatus,
  refused,
  remainingDeliveryBudgetMs,
  resolveOwnedWindowShare,
  resolveWorkspaceWriteDisabledReason,
  type OwnedWindowShare
} from './window-note-receiver-context'
import {
  countWorkspacePtyBindings,
  findWorkspaceTerminalLeafBinding,
  selectOwnedWindowTabs,
  type TerminalLeafBinding
} from './window-note-receiver-tabs'

const TERMINAL_LOOKUP_CAP_MS = 5000

type DeliverNotesDelivery = WindowDelivery & {
  request: Extract<WindowRequest, { op: 'deliverNotes' }>
}

type VerifiedTerminalTarget =
  | {
      readonly ok: true
      readonly share: OwnedWindowShare
      readonly binding: TerminalLeafBinding
      readonly supportsIncarnationGuard: boolean
    }
  | { readonly ok: false; readonly refusal: WindowReplyRefusal['reason'] }

export async function deliverNotesToTerminalTarget(
  delivery: DeliverNotesDelivery,
  prompt: string,
  isInstalled: () => boolean
): Promise<WindowReply['result']> {
  const { request, expiresAt } = delivery
  if (request.target.kind !== 'terminal' || !delivery.tabId || !delivery.groupId) {
    return refused('binding_changed')
  }
  const target = request.target
  const expectedTabId = delivery.tabId
  const expectedGroupId = delivery.groupId
  const verifyTerminalCurrent = (
    expectedRegistration: RuntimeEnvironmentRegistration | undefined,
    requireIncarnationGuard = false
  ): VerifiedTerminalTarget => {
    const state = useAppStore.getState()
    const shareResult = resolveOwnedWindowShare(state, request.display, isInstalled, expiresAt, {
      ownerKey: request.ownerKey,
      expectedRegistration
    })
    if (!shareResult.ok) {
      return shareResult
    }
    if (resolveWorkspaceWriteDisabledReason(state, request.display)) {
      return { ok: false, refusal: 'forbidden' }
    }
    const ownedTabs = selectOwnedWindowTabs(state, request.display)
    const ptyCounts = countWorkspacePtyBindings(state, request.display.workspaceKey)
    const bindingResult = findWorkspaceTerminalLeafBinding(
      state,
      ownedTabs,
      ptyCounts,
      expectedTabId,
      target.leafId
    )
    if (!bindingResult.ok) {
      return bindingResult
    }
    if (bindingResult.binding.unifiedTab.groupId !== expectedGroupId) {
      return { ok: false, refusal: 'moved' }
    }
    const remoteMismatch =
      shareResult.share.runtimeTarget.kind === 'environment' &&
      target.ptyId !==
        toRemoteRuntimePtyId(target.handle, shareResult.share.runtimeTarget.environmentId)
    if (bindingResult.binding.desktopPtyId !== target.ptyId || remoteMismatch) {
      return { ok: false, refusal: 'binding_changed' }
    }
    const paneRefusal = terminalPaneSendRefusal(
      state,
      request.display.workspaceKey,
      expectedTabId,
      target.leafId
    )
    const entry = state.agentStatusByPaneKey.get(makePaneKey(expectedTabId, target.leafId))
    if (paneRefusal || entry?.state === 'blocked' || entry?.state === 'waiting') {
      return { ok: false, refusal: 'forbidden' }
    }
    const supportsIncarnationGuard = hasVerifiedIncarnationGuardCapability(
      shareResult.share.runtimeTarget,
      request.display.server
    )
    if (requireIncarnationGuard && !supportsIncarnationGuard) {
      return { ok: false, refusal: 'binding_changed' }
    }
    if (!supportsIncarnationGuard && delivery.sameWindow !== true) {
      return { ok: false, refusal: 'unsupported' }
    }
    return {
      ok: true,
      share: shareResult.share,
      binding: bindingResult.binding,
      supportsIncarnationGuard
    }
  }
  const initial = verifyTerminalCurrent(undefined)
  if (!initial.ok) {
    return refused(initial.refusal)
  }
  const capturedRegistration = initial.share.registration
  const useIncarnationGuard = initial.supportsIncarnationGuard
  let verifiedUnsent = false
  try {
    verifiedUnsent = await verifyUnsentDiffComments(initial.share.owner, request.notes, {
      server: request.display.server,
      isCurrent: () => verifyTerminalCurrent(capturedRegistration, useIncarnationGuard).ok
    })
  } catch {
    const current = verifyTerminalCurrent(capturedRegistration, useIncarnationGuard)
    return refused(current.ok ? 'window_unavailable' : current.refusal)
  }
  if (!verifiedUnsent) {
    const current = verifyTerminalCurrent(capturedRegistration, useIncarnationGuard)
    return refused(current.ok ? 'binding_changed' : current.refusal)
  }
  const afterVerify = verifyTerminalCurrent(capturedRegistration, useIncarnationGuard)
  if (!afterVerify.ok) {
    return refused(afterVerify.refusal)
  }
  let lastGuardRefusal: WindowReplyRefusal['reason'] | null = null
  const assertOperationCurrent = (): void => {
    const current = verifyTerminalCurrent(capturedRegistration, useIncarnationGuard)
    if (!current.ok) {
      lastGuardRefusal = current.refusal
      throw createGuardedHostChangedError()
    }
  }
  const guardedTarget = captureRuntimeTargetPairing(
    afterVerify.share.runtimeTarget,
    request.display.server?.pairingRevision,
    assertOperationCurrent
  ).target
  const hostBinding = useIncarnationGuard
    ? buildGuardedTerminalHostBinding(afterVerify.share, request.display.server)
    : undefined
  const lookupBudgetMs = remainingDeliveryBudgetMs(expiresAt, TERMINAL_LOOKUP_CAP_MS)
  if (lookupBudgetMs <= 0) {
    return refused('timeout')
  }
  const lookupAbort = new AbortController()
  const lookupTimer = setTimeout(() => lookupAbort.abort(), Math.max(1, expiresAt - Date.now()))
  let terminal: RuntimeTerminalSummaryWithoutPreview | null
  try {
    terminal = await findActiveRuntimeTerminal(
      guardedTarget,
      request.display.workspaceKey,
      { tabId: expectedTabId, leafId: target.leafId },
      lookupBudgetMs,
      {
        signal: lookupAbort.signal,
        beforeSend: assertOperationCurrent,
        expectedEnvironmentPairingRevision: request.display.server?.pairingRevision,
        expectedEnvironmentRuntimeId: request.display.server?.runtimeId,
        expectedInstance: {
          handle: target.handle,
          incarnationId: target.incarnationId,
          ptyId: target.ptyId
        },
        ...(hostBinding ? { hostBinding } : {})
      }
    )
  } catch (error) {
    if (lastGuardRefusal) {
      return refused(lastGuardRefusal)
    }
    if (!isInstalled()) {
      return refused('cancelled')
    }
    if (hasRuntimeRpcErrorCode(error, 'runtime_environment_changed')) {
      return refused('binding_changed')
    }
    if (hasRuntimeRpcErrorCode(error, 'runtime_compat_block')) {
      return refused('unsupported')
    }
    return refused(
      Date.now() >= expiresAt || isRuntimeTimeout(error) ? 'timeout' : 'window_unavailable'
    )
  } finally {
    clearTimeout(lookupTimer)
  }
  if (!terminal) {
    return refused(lastGuardRefusal ?? 'binding_changed')
  }
  const beforeSend = verifyTerminalCurrent(capturedRegistration, useIncarnationGuard)
  if (!beforeSend.ok) {
    return refused(beforeSend.refusal)
  }
  lastGuardRefusal = null
  let sendResult: ActiveAgentNotesSendResult
  try {
    sendResult = await sendPromptWithGuardedPasteAndEnter(guardedTarget, terminal, prompt, {
      allowLegacyFallback: false,
      submit: true,
      ...(useIncarnationGuard ? { expectedIncarnationId: target.incarnationId, hostBinding } : {})
    })
  } catch {
    return {
      status: 'unknown',
      stage: 'dispatched',
      reason: Date.now() >= expiresAt ? 'timeout' : 'unconfirmed'
    }
  }
  const outcome = classifyActiveAgentNotesSendOutcome(sendResult)
  if (outcome.kind === 'delivered') {
    return { status: 'completed', stage: 'submitted', tabId: expectedTabId }
  }
  if (outcome.kind === 'unknown') {
    const timedOut = sendResult.code === 'runtime-timeout' || Date.now() >= expiresAt
    return {
      status: 'unknown',
      stage: outcome.stage,
      reason: timedOut ? 'timeout' : 'unconfirmed'
    }
  }
  return refused(
    lastGuardRefusal ?? mapTerminalNotExecutedStatus(sendResult, isInstalled, expiresAt)
  )
}
