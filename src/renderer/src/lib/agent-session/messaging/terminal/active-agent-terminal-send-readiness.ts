import type { RuntimeTerminalAgentStatus } from '../../../../../../shared/terminal/runtime/runtime-terminal-contracts'
import { hasRuntimeRpcErrorCode } from '../../../../../../shared/remote-runtime/rpc/runtime-rpc-error-code'
import type { ActiveAgentNotesSendFailureCode } from './active-agent-note-send-result'
import { callRuntimeRpc, callRuntimeRpcResponse } from '@/runtime/rpc/calls/runtime-rpc-call'
import { RuntimeRpcCallError } from '@/runtime/rpc/calls/runtime-rpc-result'
import { isRuntimeCompatBlockError } from '@/runtime/rpc/compatibility/runtime-protocol-compat'
import type { RuntimeClientTarget } from '../../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import {
  runtimeFailureCode,
  TERMINAL_RUNTIME_FAILURE_CODES
} from './active-agent-note-send-diagnostics'
import {
  createGuardedHostChangedError,
  guardedHostRpcOptions,
  matchesGuardedHostResponseRuntime,
  type GuardedTerminalHostBinding
} from './active-agent-terminal-host-binding'

export const ACTIVE_AGENT_SEND_RPC_TIMEOUT_MS = 15000

export type TerminalAgentSendReadiness =
  | 'sendable'
  | 'no-active-terminal'
  | 'no-agent'
  | 'permission'
  | 'status-unavailable'

export type TerminalAgentSendReadinessResult = {
  status: TerminalAgentSendReadiness
  supportsGuardedSend: boolean
  code?: ActiveAgentNotesSendFailureCode
}

export async function getTerminalAgentSendReadiness(
  runtimeTarget: RuntimeClientTarget,
  terminalHandle: string,
  options: {
    allowLegacyFallback: boolean
    expectedIncarnationId?: string
    hostBinding?: GuardedTerminalHostBinding
  }
): Promise<TerminalAgentSendReadinessResult> {
  const expectedIncarnationId = options.expectedIncarnationId
  const { hostBinding } = options
  if (expectedIncarnationId !== undefined && !expectedIncarnationId.trim()) {
    return {
      status: 'no-active-terminal',
      supportsGuardedSend: false,
      code: 'terminal_handle_stale'
    }
  }
  try {
    const statusParams = {
      terminal: terminalHandle,
      ...(expectedIncarnationId !== undefined ? { expectedIncarnationId } : {})
    }
    let agentStatus: RuntimeTerminalAgentStatus
    if (hostBinding?.kind === 'environment') {
      const response = await callRuntimeRpcResponse<{ agentStatus: RuntimeTerminalAgentStatus }>(
        runtimeTarget,
        'terminal.agentStatus',
        statusParams,
        { timeoutMs: ACTIVE_AGENT_SEND_RPC_TIMEOUT_MS, ...guardedHostRpcOptions(hostBinding) }
      )
      if (!matchesGuardedHostResponseRuntime(hostBinding, response)) {
        throw createGuardedHostChangedError()
      }
      agentStatus = response.result.agentStatus
    } else {
      ;({ agentStatus } = await callRuntimeRpc<{ agentStatus: RuntimeTerminalAgentStatus }>(
        runtimeTarget,
        'terminal.agentStatus',
        statusParams,
        { timeoutMs: ACTIVE_AGENT_SEND_RPC_TIMEOUT_MS }
      ))
    }
    if (!agentStatus.isRunningAgent) {
      return { status: 'no-agent', supportsGuardedSend: true }
    }
    if (agentStatus.status === 'permission') {
      return { status: 'permission', supportsGuardedSend: true }
    }
    return { status: 'sendable', supportsGuardedSend: true }
  } catch (error) {
    if (error instanceof RuntimeRpcCallError && error.code === 'method_not_found') {
      if (expectedIncarnationId !== undefined || !options.allowLegacyFallback) {
        // Immediate selected-target sends require agentStatus to rule out permission/action prompts on older hosts.
        return { status: 'status-unavailable', supportsGuardedSend: false }
      }
      // Focused sends still wait for tui-idle, preserving older-runtime compatibility.
      return await getLegacyTerminalAgentSendStatus(runtimeTarget, terminalHandle)
    }
    if (isRuntimeTerminalUnavailable(error)) {
      return {
        status: 'no-active-terminal',
        supportsGuardedSend: false,
        code: runtimeTerminalUnavailableCode(error)
      }
    }
    throw error
  }
}

async function getLegacyTerminalAgentSendStatus(
  runtimeTarget: RuntimeClientTarget,
  terminalHandle: string
): Promise<TerminalAgentSendReadinessResult> {
  try {
    const { isRunningAgent } = await callRuntimeRpc<{ isRunningAgent: boolean }>(
      runtimeTarget,
      'terminal.isRunningAgent',
      { terminal: terminalHandle },
      { timeoutMs: ACTIVE_AGENT_SEND_RPC_TIMEOUT_MS }
    )
    return {
      status: isRunningAgent ? 'sendable' : 'no-agent',
      supportsGuardedSend: false
    }
  } catch (error) {
    if (isRuntimeTerminalUnavailable(error)) {
      return {
        status: 'no-active-terminal',
        supportsGuardedSend: false,
        code: runtimeTerminalUnavailableCode(error)
      }
    }
    throw error
  }
}

function runtimeTerminalUnavailableCode(error: unknown): ActiveAgentNotesSendFailureCode {
  return runtimeFailureCode(error) ?? 'runtime-unverifiable'
}

export function isRuntimeTimeout(error: unknown): boolean {
  if (hasRuntimeRpcErrorCode(error, 'runtime_timeout')) {
    return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('timeout')
}

export function isRuntimeTerminalUnavailable(error: unknown): boolean {
  return TERMINAL_RUNTIME_FAILURE_CODES.some((code) => hasRuntimeRpcErrorCode(error, code))
}

export function isRuntimeTerminalNotWritable(error: unknown): boolean {
  return hasRuntimeRpcErrorCode(error, 'terminal_not_writable')
}

export function isRuntimePreDispatchRefusal(error: unknown): boolean {
  return (
    isRuntimeCompatBlockError(error) ||
    hasRuntimeRpcErrorCode(error, 'runtime_environment_changed') ||
    hasRuntimeRpcErrorCode(error, 'invalid_argument') ||
    hasRuntimeRpcErrorCode(error, 'method_not_found')
  )
}
