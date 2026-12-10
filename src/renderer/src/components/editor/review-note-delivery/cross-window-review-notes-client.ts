import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { OrcaWindowId } from '../../../../../shared/multi-window/window-descriptor-types'
import {
  REVIEW_NOTES_DELIVER_METHOD,
  REVIEW_NOTES_LAUNCH_METHOD,
  REVIEW_NOTES_RPC_NAMESPACE
} from '../../../../../shared/multi-window/window-bus-protocol'
import type { LaunchSource } from '../../../../../shared/telemetry/schemas/telemetry-property-schemas'
import type { ActiveAgentNotesSendResult } from '@/lib/agent-session/messaging/terminal/active-agent-note-send-result'
import {
  RIGHT_SIDEBAR_DELEGATION_NAMESPACE,
  resolvePrimaryWindowBusTarget
} from '@/window-bus/right-sidebar-delegation-client'
import { callWindowRpc, type WindowBusClient } from '@/window-bus/window-bus-client'

// Launching a new agent + waiting for prompt-paste readiness (including remote hosts) can exceed the default RPC timeout.
export const REVIEW_NOTES_LAUNCH_RPC_TIMEOUT_MS = 90_000
export const REVIEW_NOTES_DELIVER_RPC_TIMEOUT_MS = 30_000

export type ReviewNotesDeliveryMode = 'send' | 'add-to-chat'

export type DeliverReviewNotesRequest = {
  readonly targetKey: string
  readonly prompt: string
  readonly mode: ReviewNotesDeliveryMode
  readonly launchSource?: LaunchSource
}

export type DeliverReviewNotesResponse = ActiveAgentNotesSendResult & {
  readonly structured?: boolean
}

export type LaunchReviewNotesAgentRequest = {
  readonly agent: TuiAgent
  readonly worktreeId: string
  readonly requestedSurface?: 'terminal' | 'chat'
  readonly selectedExecutionHostId?: ExecutionHostId
  readonly prompt?: string
  readonly promptDelivery?: 'auto-submit' | 'draft' | 'submit-after-ready'
  readonly launchSource?: LaunchSource
  readonly promptKeptByCaller?: boolean
  readonly agentArgs?: string | null
  readonly sessionOptions?: Readonly<Record<string, string>>
  readonly chatSessionOptions?: Readonly<Record<string, string>>
}

export type LaunchReviewNotesAgentResponse =
  | {
      readonly ok: true
      readonly delivered: boolean
      readonly failure?: ActiveAgentNotesSendResult
    }
  | {
      readonly ok: false
      readonly refused: true
      readonly message: string
      readonly failure?: ActiveAgentNotesSendResult
    }

export async function deliverReviewNotesToWindowTarget(
  hostWindowId: OrcaWindowId,
  request: DeliverReviewNotesRequest,
  client?: WindowBusClient
): Promise<DeliverReviewNotesResponse> {
  const target = { kind: 'unicast' as const, windowId: hostWindowId }
  const options = { timeoutMs: REVIEW_NOTES_DELIVER_RPC_TIMEOUT_MS }
  return client
    ? client.callWindowRpc<DeliverReviewNotesResponse>(
        target,
        REVIEW_NOTES_RPC_NAMESPACE,
        REVIEW_NOTES_DELIVER_METHOD,
        [request],
        options
      )
    : callWindowRpc<DeliverReviewNotesResponse>(
        target,
        REVIEW_NOTES_RPC_NAMESPACE,
        REVIEW_NOTES_DELIVER_METHOD,
        [request],
        options
      )
}

export async function launchReviewNotesAgentInPrimary(
  request: LaunchReviewNotesAgentRequest,
  client?: WindowBusClient
): Promise<LaunchReviewNotesAgentResponse> {
  const target = resolvePrimaryWindowBusTarget()
  const options = { timeoutMs: REVIEW_NOTES_LAUNCH_RPC_TIMEOUT_MS }
  try {
    return client
      ? await client.callWindowRpc<LaunchReviewNotesAgentResponse>(
          target,
          REVIEW_NOTES_RPC_NAMESPACE,
          REVIEW_NOTES_LAUNCH_METHOD,
          [request],
          options
        )
      : await callWindowRpc<LaunchReviewNotesAgentResponse>(
          target,
          REVIEW_NOTES_RPC_NAMESPACE,
          REVIEW_NOTES_LAUNCH_METHOD,
          [request],
          options
        )
  } catch (error) {
    return {
      ok: false,
      refused: true,
      message: error instanceof Error ? error.message : 'Could not reach the main Orca window.',
      failure: { status: 'status-unavailable', code: 'runtime-unverifiable' }
    }
  }
}

export async function delegateOpenAgentSettingsInPrimary(
  client?: WindowBusClient
): Promise<boolean> {
  const target = resolvePrimaryWindowBusTarget()
  try {
    const result = client
      ? await client.callWindowRpc<{ ok: boolean }>(
          target,
          RIGHT_SIDEBAR_DELEGATION_NAMESPACE,
          'openAgentSettings',
          []
        )
      : await callWindowRpc<{ ok: boolean }>(
          target,
          RIGHT_SIDEBAR_DELEGATION_NAMESPACE,
          'openAgentSettings',
          []
        )
    return result?.ok === true
  } catch {
    return false
  }
}
