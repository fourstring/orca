import {
  isTerminalInputPaused,
  TerminalInputPausedError,
  type TerminalInputSource
} from '../../../terminal/input/terminal-input-admission'
import { isTerminalIncarnationRefusalError } from '../../../terminal/input/terminal-incarnation-guard'
import type { RpcCallerIdentity } from '../../callers/rpc-caller-identity'
import { InvalidArgumentError } from '../../core'
import { assertTerminalAgentSendable } from '../../terminal/terminal-agent-send-guard'
import { isTerminalQueryReply } from '../../../../../shared/terminal/protocol/queries/terminal-query-reply'
import type { RuntimeTerminalSend } from '../../../../../shared/terminal/runtime/runtime-terminal-send-contract'
import type { OrcaRuntimeService } from '../../../orca-runtime'
import type { RuntimeTerminalDriverState } from '../../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import {
  TERMINAL_INPUT_MAX_BYTES,
  TERMINAL_INPUT_TOO_LARGE_ERROR,
  isTerminalInputTooLargeWithYield
} from '../../../../../shared/terminal/input/terminal-input'
import type { TerminalViewportClient } from './terminal-stream-types'
import type { TerminalInputEncoding } from '../../../../../shared/terminal/input/terminal-binary-input'

export function terminalInputSourceForClient(
  client: TerminalViewportClient | undefined,
  caller?: RpcCallerIdentity
): TerminalInputSource {
  if (client?.type === 'mobile') {
    return 'mobile'
  }
  if (!client) {
    return 'legacy'
  }
  if (caller?.kind === 'local-cli') {
    return 'programmatic'
  }
  // Paired CLI versions already declare this source; authentication and floor remain unchanged.
  if (caller?.kind === 'paired-device' && client.type === 'desktop' && client.id === 'orca-cli') {
    return 'programmatic'
  }
  return 'desktop'
}

export function isTerminalInputLockedForClient(
  runtime: OrcaRuntimeService,
  ptyId: string,
  client: TerminalViewportClient | undefined
): boolean {
  return isTerminalInputPaused(runtime, ptyId, terminalInputSourceForClient(client))
}

export async function assertTerminalSendTextWithinLimit(text: string | undefined): Promise<void> {
  if (!text) {
    return
  }
  // Validate paste-sized payloads outside Zod so large requests yield before dispatch.
  if (await isTerminalInputTooLargeWithYield(text, TERMINAL_INPUT_MAX_BYTES)) {
    throw new InvalidArgumentError(TERMINAL_INPUT_TOO_LARGE_ERROR)
  }
}

/** Replace mobile client-supplied ids (legacy phones send bearer tokens) with the non-secret paired device id. */
export function canonicalMobileViewportClient<T extends TerminalViewportClient>(
  client: T | undefined,
  pairedDeviceId: string | undefined
): T | undefined {
  if (client?.type === 'mobile' && pairedDeviceId) {
    return { ...client, id: pairedDeviceId }
  }
  return client
}

/** Validate a mobile terminal query-reply request and return the canonical client id for authority lookup. */
export function validateMobileQueryReplyClientId(
  params: {
    inputKind?: string
    text?: string
    enter?: unknown
    interrupt?: unknown
    agentPrompt?: unknown
    requireAgentStatus?: unknown
    client?: TerminalViewportClient
  },
  connectionClientId: string | undefined,
  canonicalClient: TerminalViewportClient | undefined
): string | null {
  if (params.inputKind !== 'query-reply') {
    return null
  }
  const rawId = connectionClientId ?? params.client?.id
  if (
    !params.text ||
    !isTerminalQueryReply(params.text) ||
    params.enter === true ||
    params.interrupt === true ||
    params.agentPrompt === true ||
    params.requireAgentStatus !== undefined ||
    params.client?.type !== 'mobile' ||
    !rawId ||
    (connectionClientId !== undefined && params.client.id !== connectionClientId)
  ) {
    throw new InvalidArgumentError('Invalid terminal query reply')
  }
  return canonicalClient?.id ?? rawId
}

export function resolveMobileFloorClientId(
  driver: RuntimeTerminalDriverState | null,
  client: TerminalViewportClient | undefined
): string | null {
  if (client?.type === 'mobile') {
    return client.id
  }
  if (!client && driver?.kind === 'mobile') {
    return driver.clientId
  }
  return null
}

export type TerminalStreamInputOutcome = 'delivered' | 'rejected' | 'failed' | 'paused'

function isTerminalStreamInputRejection(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('terminal_not_writable') || message.includes('terminal_handle_stale')
}

export async function sendTerminalStreamInput(
  runtime: OrcaRuntimeService,
  args: {
    terminal: string
    text: string
    client: TerminalViewportClient | undefined
    isMobile: boolean
    arrivedAt?: number
    encoding?: TerminalInputEncoding
    /** Waits for the provider's handoff; one that may have written is `failed`, not `rejected`. */
    requireWriteSettlement?: boolean
  }
): Promise<TerminalStreamInputOutcome> {
  const inputSource = terminalInputSourceForClient(args.client)
  const action = { text: args.text, enter: false, interrupt: false }
  const clientId = args.isMobile ? args.client?.id : undefined
  const floorClaim: MobileInputFloorClaimHolder = { current: null }
  const settlement = args.requireWriteSettlement ? { requireWriteSettlement: true as const } : {}
  try {
    const result = await runtime.sendTerminal(args.terminal, action, {
      inputKind: 'driving',
      inputSource,
      arrivedAt: args.arrivedAt,
      ...(args.encoding === 'latin1'
        ? { encoding: 'latin1' as const, bypassPluginHooks: true as const }
        : {}),
      ...settlement,
      ...(clientId
        ? {
            reserveWrite: (writePtyId: string) => {
              const claim = runtime.beginMobileInputFloor(writePtyId, clientId)
              if (!claim) {
                throw new Error('mobile_input_floor_unavailable')
              }
              floorClaim.current = claim
            },
            afterWrite: () => commitMobileInputFloorClaim(floorClaim)
          }
        : {})
    })
    const outcome = streamInputOutcome(result)
    if (outcome === 'rejected') {
      floorClaim.current?.rollback()
    }
    return outcome
  } catch (error) {
    floorClaim.current?.rollback()
    if (error instanceof TerminalInputPausedError) {
      return 'paused'
    }
    return isTerminalStreamInputRejection(error) ? 'rejected' : 'failed'
  }
}

function streamInputOutcome(result: RuntimeTerminalSend): TerminalStreamInputOutcome {
  if (result.writeSettlement?.outcome === 'unverifiable') {
    // Why: only bytes that may already be in flight are ambiguous; the rest are a proven refusal.
    return result.writeSettlement.bytesHandedToTransport ? 'failed' : 'rejected'
  }
  return result.accepted ? 'delivered' : 'rejected'
}

export type MobileInputFloorClaimHolder = {
  current: ReturnType<OrcaRuntimeService['beginMobileInputFloor']>
}

export async function commitMobileInputFloorClaim(
  claim: MobileInputFloorClaimHolder
): Promise<void> {
  const current = claim.current
  if (!current) {
    return
  }
  try {
    await current.commit()
  } finally {
    // After runtime yields, reserve again if desktop reclaimed the floor before the next write.
    if (claim.current === current) {
      claim.current = null
    }
  }
}

export function getTerminalSendGuardRefusedReason(
  error: unknown
): 'no-agent' | 'permission' | 'approval-unseen' | undefined {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes('terminal_guard_permission')) {
    return 'permission'
  }
  if (message.includes('terminal_guard_approval_unseen')) {
    return 'approval-unseen'
  }
  if (message.includes('terminal_guard_no_agent')) {
    return 'no-agent'
  }
  return undefined
}

export function isTerminalSendGuardNotWritable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return message.includes('terminal_guard_not_writable')
}

export function isTerminalSendFencedZeroWriteRefusal(
  error: unknown,
  expectedIncarnationId: string | undefined
): boolean {
  return expectedIncarnationId !== undefined && isTerminalIncarnationRefusalError(error)
}

export function createTerminalSendPreconditionGuard(
  runtime: OrcaRuntimeService,
  handle: string,
  expectedIncarnationId: string | undefined
): (ptyId?: string) => Promise<void> {
  return async (ptyId?: string): Promise<void> => {
    await assertTerminalAgentSendable({
      runtime,
      handle,
      expectedIncarnationId,
      assertWritable: () => {
        assertTerminalSendExactPtyBinding(runtime, handle, ptyId, expectedIncarnationId)
      }
    })
  }
}

export function resolveTerminalSendRefusal(
  handle: string,
  error: unknown,
  options: { expectedIncarnationId?: string; allowInputPaused?: boolean } = {}
): { send: RuntimeTerminalSend } | null {
  const refusedReason = getTerminalSendGuardRefusedReason(error)
  if (refusedReason) {
    return { send: { handle, accepted: false, bytesWritten: 0, refusedReason } }
  }
  if (
    (options.allowInputPaused && error instanceof TerminalInputPausedError) ||
    isTerminalSendGuardNotWritable(error) ||
    isTerminalSendFencedZeroWriteRefusal(error, options.expectedIncarnationId)
  ) {
    return { send: { handle, accepted: false, bytesWritten: 0 } }
  }
  return null
}

export async function prepareTerminalSendTargetLeaf(
  runtime: OrcaRuntimeService,
  params: {
    terminal: string
    expectedIncarnationId?: string
    inputKind?: string
    text?: string
    enter?: unknown
  },
  signal: AbortSignal | undefined
): Promise<{ ok: true; leaf: { ptyId: string | null } | null } | { ok: false }> {
  if (params.expectedIncarnationId !== undefined) {
    try {
      const ptyId = runtime.assertExactLiveTerminalIncarnation(
        params.terminal,
        params.expectedIncarnationId,
        { requireWritable: true }
      )
      return { ok: true, leaf: { ptyId } }
    } catch (error) {
      if (isTerminalIncarnationRefusalError(error)) {
        return { ok: false }
      }
      throw error
    }
  }
  // A slept agent resumes in place first, so every check below reads its woken process.
  if (params.inputKind !== 'query-reply' && (params.text || params.enter)) {
    await runtime.wakeSleptAgentHandle(params.terminal, { signal })
  }
  return { ok: true, leaf: runtime.resolveLiveLeafForHandle(params.terminal) }
}

export function assertTerminalSendExactPtyBinding(
  runtime: OrcaRuntimeService,
  handle: string,
  expectedPtyId: string | undefined,
  expectedIncarnationId?: string
): void {
  try {
    if (expectedIncarnationId !== undefined) {
      runtime.assertExactLiveTerminalIncarnation(handle, expectedIncarnationId, {
        expectedPtyId,
        requireWritable: true
      })
      return
    }
    if (expectedPtyId && runtime.resolveLiveLeafForHandle(handle)?.ptyId === expectedPtyId) {
      return
    }
  } catch {
    // Fall through to the stable guarded-send result below.
  }
  throw new Error('terminal_guard_not_writable')
}
