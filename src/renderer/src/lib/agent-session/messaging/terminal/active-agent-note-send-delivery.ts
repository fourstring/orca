import type { RuntimeTerminalSend } from '../../../../../../shared/terminal/runtime/runtime-terminal-send-contract'
import type { RuntimeTerminalSummary } from '../../../../../../shared/terminal/runtime/runtime-terminal-contracts'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../../shared/execution-host/execution-host'
import { getUtf8ByteLength } from '../../../../../../shared/text/utf8-byte-limits'
import {
  sanitizeBracketedPasteText as sanitizeTerminalPasteText,
  BRACKETED_PASTE_START as BRACKETED_PASTE_BEGIN,
  BRACKETED_PASTE_END
} from '../../../../../../shared/terminal/input/terminal-bracketed-paste-text'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import '../paste/agent-paste-draft'
import {
  resolvePasteIngestHostPlatform,
  waitForAgentPasteEnterDelay
} from '../paste/agent-paste-enter-delay'
import {
  resolveRemotePtyOwnerMachine,
  type RemotePtyOwnerMachine
} from '@/components/terminal-pane/pty-transport/host-ownership/pty-owner-machine-platform'
import type { ActiveAgentNotesSendResult } from './active-agent-note-send-result'
import {
  hostBindingMatchesTarget,
  resolveGuardedTerminalHostBinding,
  sendGuardedTerminalRpc,
  type GuardedTerminalHostBinding
} from './active-agent-terminal-host-binding'
import {
  ACTIVE_AGENT_SEND_RPC_TIMEOUT_MS,
  getTerminalAgentSendReadiness,
  isRuntimePreDispatchRefusal,
  isRuntimeTerminalNotWritable,
  isRuntimeTerminalUnavailable,
  isRuntimeTimeout
} from './active-agent-terminal-send-readiness'
import {
  codeForReadinessStatus,
  runtimeFailureCode,
  runtimeFailureFallbackCode
} from './active-agent-note-send-diagnostics'

const ORCA_DESKTOP_TERMINAL_CLIENT = { id: 'orca-desktop', type: 'desktop' as const }

function isGuardedTerminalSendSettled(
  send: RuntimeTerminalSend,
  requireWriteSettlement: boolean
): boolean {
  return requireWriteSettlement
    ? send.accepted === true && send.writeSettlement?.outcome === 'accepted'
    : send.accepted === true
}

function isGuardedTerminalSendAmbiguous(
  send: RuntimeTerminalSend,
  requireWriteSettlement: boolean
): boolean {
  return (
    (send.writeSettlement?.outcome === 'unverifiable' &&
      send.writeSettlement.bytesHandedToTransport) ||
    (requireWriteSettlement &&
      send.accepted === true &&
      send.writeSettlement?.outcome !== 'refused')
  )
}

export type GuardedTerminalPasteAndEnterOptions = {
  allowLegacyFallback: boolean
  submit?: boolean
  /** Exact PTY incarnation fence; requires verified terminal.send-incarnation-guard.v1 on remote hosts and forbids legacy fallback. */
  expectedIncarnationId?: string
  /** Pre-selected remote environment IDs advertising terminal.send-incarnation-guard.v1; defaults to current verified host statuses. */
  incarnationGuardEnvironmentIds?: ReadonlySet<string>
  /** Verified host pin reused from terminal discovery so list, status, paste and Enter stay on one runtime. */
  hostBinding?: GuardedTerminalHostBinding
}

export async function sendPromptWithLegacyCombinedSend(
  runtimeTarget: Parameters<typeof callRuntimeRpc>[0],
  terminalHandle: string,
  prompt: string,
  submit = true
): Promise<ActiveAgentNotesSendResult> {
  try {
    const { send } = await callRuntimeRpc<{ send: RuntimeTerminalSend }>(
      runtimeTarget,
      'terminal.send',
      {
        terminal: terminalHandle,
        text: prompt,
        enter: submit,
        client: ORCA_DESKTOP_TERMINAL_CLIENT
      },
      { timeoutMs: ACTIVE_AGENT_SEND_RPC_TIMEOUT_MS }
    )
    return send.accepted
      ? { status: 'sent' }
      : { status: 'not-writable', code: 'terminal-send-refused' }
  } catch (error) {
    if (isRuntimeTerminalUnavailable(error)) {
      return {
        status: 'no-active-terminal',
        code: runtimeFailureCode(error) ?? 'runtime-unverifiable'
      }
    }
    if (isRuntimeTerminalNotWritable(error)) {
      return { status: 'not-writable', code: 'terminal_not_writable' }
    }
    throw error
  }
}

export async function sendPromptWithGuardedPasteAndEnter(
  runtimeTarget: Parameters<typeof callRuntimeRpc>[0],
  terminal: Pick<RuntimeTerminalSummary, 'handle' | 'executionHostId'>,
  prompt: string,
  options: GuardedTerminalPasteAndEnterOptions
): Promise<ActiveAgentNotesSendResult> {
  const terminalHandle = terminal.handle
  const expectedIncarnationId = options.expectedIncarnationId
  let hostBinding: GuardedTerminalHostBinding | undefined
  if (expectedIncarnationId !== undefined) {
    if (!expectedIncarnationId.trim()) {
      return { status: 'no-active-terminal', code: 'terminal_handle_stale' }
    }
    if (hostBindingMatchesTarget(options.hostBinding, runtimeTarget)) {
      hostBinding = options.hostBinding
    } else {
      const resolved = await resolveGuardedTerminalHostBinding(runtimeTarget, {
        timeoutMs: ACTIVE_AGENT_SEND_RPC_TIMEOUT_MS,
        incarnationGuardEnvironmentIds: options.incarnationGuardEnvironmentIds
      })
      if (!resolved.ok) {
        return resolved.result
      }
      hostBinding = resolved.binding
    }
  }
  const readinessOptions =
    expectedIncarnationId !== undefined
      ? { allowLegacyFallback: false, expectedIncarnationId, hostBinding }
      : options
  let initialAgentStatus
  try {
    initialAgentStatus = await getTerminalAgentSendReadiness(
      runtimeTarget,
      terminalHandle,
      readinessOptions
    )
  } catch (error) {
    return { status: 'status-unavailable', code: runtimeFailureFallbackCode(error) }
  }
  if (
    initialAgentStatus.status !== 'sendable' &&
    !(initialAgentStatus.status === 'no-agent' && initialAgentStatus.supportsGuardedSend)
  ) {
    return {
      status: initialAgentStatus.status,
      code: initialAgentStatus.code ?? codeForReadinessStatus(initialAgentStatus.status)
    }
  }

  const pastePayload = `${BRACKETED_PASTE_BEGIN}${sanitizeTerminalPasteText(prompt)}${BRACKETED_PASTE_END}`
  try {
    const fenced = expectedIncarnationId !== undefined
    const pasteReply = await sendGuardedTerminalRpc(
      runtimeTarget,
      {
        terminal: terminalHandle,
        ...(fenced ? { expectedIncarnationId, requireWriteSettlement: true as const } : {}),
        text: pastePayload,
        requireAgentStatus: 'sendable' as const,
        client: ORCA_DESKTOP_TERMINAL_CLIENT
      },
      ACTIVE_AGENT_SEND_RPC_TIMEOUT_MS,
      hostBinding,
      fenced
    )
    if (pasteReply.runtimeMismatch) {
      return { status: 'partial-submit-failed', code: 'runtime-unverifiable' }
    }
    const { send } = pasteReply
    if (!isGuardedTerminalSendSettled(send, fenced)) {
      if (isGuardedTerminalSendAmbiguous(send, fenced)) {
        return { status: 'partial-submit-failed', code: 'runtime-unverifiable' }
      }
      if (send.refusedReason === 'permission') {
        return { status: 'permission', code: 'terminal-send-permission' }
      }
      if (send.refusedReason === 'approval-unseen') {
        return { status: 'approval-unseen', code: 'terminal-send-approval-unseen' }
      }
      if (send.refusedReason === 'no-agent') {
        return { status: 'no-agent', code: 'no-agent' }
      }
      return { status: 'not-writable', code: 'terminal-send-refused' }
    }
  } catch (error) {
    if (isRuntimeTerminalUnavailable(error)) {
      return {
        status: 'no-active-terminal',
        code: runtimeFailureCode(error) ?? 'runtime-unverifiable'
      }
    }
    if (isRuntimeTerminalNotWritable(error)) {
      return { status: 'not-writable', code: 'terminal_not_writable' }
    }
    if (isRuntimePreDispatchRefusal(error)) {
      return { status: 'status-unavailable', code: 'runtime-unverifiable' }
    }
    return { status: 'partial-submit-failed', code: runtimeFailureFallbackCode(error) }
  }

  // Without submit the pasted text waits, editable, in the agent's input (Add to chat).
  if (options.submit === false) {
    return { status: 'sent' }
  }
  await waitForAgentPasteEnterDelay(
    resolvePasteIngestHostPlatform(pasteIngestMachine(runtimeTarget, terminal)),
    getUtf8ByteLength(pastePayload)
  )
  try {
    const submitAgentStatus = await getTerminalAgentSendReadiness(
      runtimeTarget,
      terminalHandle,
      readinessOptions
    )
    if (
      submitAgentStatus.status !== 'sendable' &&
      !(submitAgentStatus.status === 'no-agent' && submitAgentStatus.supportsGuardedSend)
    ) {
      return {
        status: 'partial-submit-failed',
        code: submitAgentStatus.code ?? 'submit-readiness-lost'
      }
    }
  } catch (error) {
    return {
      status: 'partial-submit-failed',
      code:
        runtimeFailureCode(error) ??
        (isRuntimeTimeout(error) ? 'runtime-timeout' : 'submit-terminal-unavailable')
    }
  }

  try {
    const fenced = expectedIncarnationId !== undefined
    const submitReply = await sendGuardedTerminalRpc(
      runtimeTarget,
      {
        terminal: terminalHandle,
        ...(fenced ? { expectedIncarnationId, requireWriteSettlement: true as const } : {}),
        enter: true,
        requireAgentStatus: 'sendable' as const,
        client: ORCA_DESKTOP_TERMINAL_CLIENT
      },
      ACTIVE_AGENT_SEND_RPC_TIMEOUT_MS,
      hostBinding,
      fenced
    )
    if (submitReply.runtimeMismatch) {
      return { status: 'unconfirmed', code: 'runtime-unverifiable' }
    }
    const { send } = submitReply
    if (isGuardedTerminalSendSettled(send, fenced)) {
      return { status: 'sent' }
    }
    return isGuardedTerminalSendAmbiguous(send, fenced)
      ? { status: 'unconfirmed', code: 'runtime-unverifiable' }
      : { status: 'partial-submit-failed', code: 'submit-send-refused' }
  } catch (error) {
    if (
      isRuntimeTerminalUnavailable(error) ||
      isRuntimeTerminalNotWritable(error) ||
      isRuntimePreDispatchRefusal(error)
    ) {
      return {
        status: 'partial-submit-failed',
        code: runtimeFailureCode(error) ?? 'submit-send-error'
      }
    }
    return { status: 'unconfirmed', code: runtimeFailureFallbackCode(error) }
  }
}

/** The PTY's own machine: a paired server's SSH target is not the server; older hosts omit the host id. */
function pasteIngestMachine(
  runtimeTarget: Parameters<typeof callRuntimeRpc>[0],
  terminal: Pick<RuntimeTerminalSummary, 'executionHostId'>
): RemotePtyOwnerMachine | null {
  const environmentId = runtimeTarget.kind === 'environment' ? runtimeTarget.environmentId : null
  return resolveRemotePtyOwnerMachine(
    {
      executionHostId: terminal.executionHostId ?? LOCAL_EXECUTION_HOST_ID,
      runtimeEnvironmentId: environmentId
    },
    { getRuntimeEnvironmentId: () => environmentId }
  )
}
