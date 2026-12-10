import type {
  DeliverReviewNotesRequest,
  DeliverReviewNotesResponse,
  LaunchReviewNotesAgentRequest
} from '@/components/editor/review-note-delivery/cross-window-review-notes-client'
import { isTuiAgent } from '../../../shared/agent-launch/catalog/tui-agent-config'
import { parseExecutionHostId } from '../../../shared/execution-host/execution-host'
import {
  launchSourceSchema,
  type LaunchSource
} from '../../../shared/telemetry/schemas/telemetry-property-schemas'
import { isRecord } from './window-bus-wire'

const isStringRecord = (value: unknown): value is Readonly<Record<string, string>> =>
  isRecord(value) &&
  !Array.isArray(value) &&
  Object.values(value).every((v) => typeof v === 'string')

function parseOptionalLaunchSource(raw: unknown): LaunchSource | undefined | null {
  if (raw === undefined) {
    return undefined
  }
  const parsed = launchSourceSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export function parseDeliverReviewNotesRequest(raw: unknown): DeliverReviewNotesRequest | null {
  if (!isRecord(raw)) {
    return null
  }
  const launchSource = parseOptionalLaunchSource(raw.launchSource)
  if (
    typeof raw.targetKey !== 'string' ||
    raw.targetKey.trim().length === 0 ||
    typeof raw.prompt !== 'string' ||
    (raw.mode !== 'send' && raw.mode !== 'add-to-chat') ||
    launchSource === null
  ) {
    return null
  }
  return {
    targetKey: raw.targetKey,
    prompt: raw.prompt,
    mode: raw.mode,
    ...(launchSource !== undefined ? { launchSource } : {})
  }
}

export function parseLaunchReviewNotesAgentRequest(
  raw: unknown
): LaunchReviewNotesAgentRequest | null {
  if (!isRecord(raw)) {
    return null
  }
  if (
    !isTuiAgent(raw.agent) ||
    typeof raw.worktreeId !== 'string' ||
    raw.worktreeId.trim().length === 0
  ) {
    return null
  }
  if (
    raw.requestedSurface !== undefined &&
    raw.requestedSurface !== 'terminal' &&
    raw.requestedSurface !== 'chat'
  ) {
    return null
  }
  const parsedHost =
    raw.selectedExecutionHostId === undefined
      ? undefined
      : typeof raw.selectedExecutionHostId === 'string'
        ? (parseExecutionHostId(raw.selectedExecutionHostId)?.id ?? null)
        : null
  if (parsedHost === null) {
    return null
  }
  if (raw.prompt !== undefined && typeof raw.prompt !== 'string') {
    return null
  }
  if (
    raw.promptDelivery !== undefined &&
    raw.promptDelivery !== 'auto-submit' &&
    raw.promptDelivery !== 'draft' &&
    raw.promptDelivery !== 'submit-after-ready'
  ) {
    return null
  }
  const launchSource = parseOptionalLaunchSource(raw.launchSource)
  if (launchSource === null) {
    return null
  }
  if (raw.promptKeptByCaller !== undefined && typeof raw.promptKeptByCaller !== 'boolean') {
    return null
  }
  if (raw.agentArgs !== undefined && raw.agentArgs !== null && typeof raw.agentArgs !== 'string') {
    return null
  }
  if (raw.sessionOptions !== undefined && !isStringRecord(raw.sessionOptions)) {
    return null
  }
  if (raw.chatSessionOptions !== undefined && !isStringRecord(raw.chatSessionOptions)) {
    return null
  }
  return {
    agent: raw.agent,
    worktreeId: raw.worktreeId,
    ...(raw.requestedSurface !== undefined ? { requestedSurface: raw.requestedSurface } : {}),
    ...(parsedHost !== undefined ? { selectedExecutionHostId: parsedHost } : {}),
    ...(raw.prompt !== undefined ? { prompt: raw.prompt } : {}),
    ...(raw.promptDelivery !== undefined ? { promptDelivery: raw.promptDelivery } : {}),
    ...(launchSource !== undefined ? { launchSource } : {}),
    ...(raw.promptKeptByCaller !== undefined ? { promptKeptByCaller: raw.promptKeptByCaller } : {}),
    ...(raw.agentArgs !== undefined ? { agentArgs: raw.agentArgs } : {}),
    ...(raw.sessionOptions !== undefined ? { sessionOptions: raw.sessionOptions } : {}),
    ...(raw.chatSessionOptions !== undefined ? { chatSessionOptions: raw.chatSessionOptions } : {})
  }
}

export function mapAdmissionRefusalToNotesSendResult(
  code: 'AGENT_TARGET_NOT_FOUND' | 'AGENT_INPUT_BLOCKED',
  reason: string,
  structured: boolean
): DeliverReviewNotesResponse {
  if (code === 'AGENT_TARGET_NOT_FOUND') {
    return {
      status: 'no-active-terminal',
      code: structured ? 'session-send-refused' : 'terminal_gone',
      structured
    }
  }
  if (reason === 'Agent needs permission') {
    return { status: 'permission', code: 'terminal-send-permission', structured }
  }
  if (
    reason === 'Agent may be waiting for approval' ||
    reason === 'Agent is waiting for approval'
  ) {
    return { status: 'approval-unseen', code: 'terminal-send-approval-unseen', structured }
  }
  if (reason === 'Update Orca on this host to send to this agent') {
    return { status: 'host-update-required', code: 'host-send-approval-guard-missing', structured }
  }
  return {
    status: 'not-writable',
    code: structured ? 'session-send-refused' : 'terminal-send-refused',
    structured
  }
}
