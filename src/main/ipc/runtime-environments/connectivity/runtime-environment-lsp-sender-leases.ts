import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import type { RuntimeRpcFailure } from '../../../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import { isFullTrustRendererSender } from '../../renderer-requests/main-renderer-sender-trust'
import {
  acquireSenderDocumentTurn,
  dispatchRemoteLeaseRelease,
  flushPendingRetiredForEnvironment,
  hasPendingRetiredForEnvironment,
  isPlainObjectRecord as isRecord
} from './runtime-environment-lsp-lease-release-queue'
import {
  prepareRemoteLspOutboundDispatch,
  sanitizeInboundRemoteLspLeaseParams,
  type CapturedRemoteLspSenderLease,
  type StampedRemoteLspDispatch
} from './runtime-environment-lsp-outbound-lease'

export {
  flushPendingRetiredForEnvironment,
  prepareRemoteLspOutboundDispatch,
  sanitizeInboundRemoteLspLeaseParams,
  type CapturedRemoteLspSenderLease,
  type StampedRemoteLspDispatch
}

type SenderRemoteLspState = {
  sender: WebContents
  generation: number
  destroyed: boolean
  clientInstanceId: string
  environmentIds: Set<string>
  getUserDataPath: () => string
}

export type TrustedLspIpcInvokeEvent = {
  sender?: WebContents | null
  senderFrame?: unknown
}

const DESKTOP_PROCESS_NONCE = randomUUID()
const senderStates = new Map<number, SenderRemoteLspState>()
let nextSenderGeneration = 1

function mintSenderInstanceId(senderId: number, generation: number): string {
  return `desktop-sender:${DESKTOP_PROCESS_NONCE}:${senderId}:${generation}`
}

function retireSenderState(state: SenderRemoteLspState, destroyed: boolean): void {
  if (senderStates.get(state.sender.id) !== state) {
    return
  }
  const retiredInstanceId = state.clientInstanceId
  const touchedEnvironments = Array.from(state.environmentIds)
  state.environmentIds.clear()
  if (destroyed) {
    state.destroyed = true
    senderStates.delete(state.sender.id)
  } else {
    const nextGen = nextSenderGeneration++
    state.generation = nextGen
    state.clientInstanceId = mintSenderInstanceId(state.sender.id, nextGen)
  }
  if (touchedEnvironments.length === 0) {
    return
  }
  const userDataPath = state.getUserDataPath()
  for (const environmentId of touchedEnvironments) {
    dispatchRemoteLeaseRelease(userDataPath, environmentId, retiredInstanceId)
  }
}

function ensureSenderState(
  sender: WebContents,
  getUserDataPath: () => string
): SenderRemoteLspState {
  const existing = senderStates.get(sender.id)
  if (existing?.sender === sender && !existing.destroyed) {
    existing.getUserDataPath = getUserDataPath
    return existing
  }
  if (existing) {
    retireSenderState(existing, true)
  }
  const gen = nextSenderGeneration++
  const state: SenderRemoteLspState = {
    sender,
    generation: gen,
    destroyed: false,
    clientInstanceId: mintSenderInstanceId(sender.id, gen),
    environmentIds: new Set(),
    getUserDataPath
  }
  senderStates.set(sender.id, state)
  const onDocumentRetired = (): void => retireSenderState(state, false)
  sender.on('did-navigate', onDocumentRetired)
  sender.on('render-process-gone', onDocumentRetired)
  sender.once('destroyed', () => retireSenderState(state, true))
  return state
}

export function guardInboundRendererLspRpcCall(
  event: TrustedLspIpcInvokeEvent | undefined,
  method: string
): RuntimeRpcFailure | null {
  if (method === 'lsp.releaseClientLeases') {
    return {
      id: method,
      ok: false,
      error: {
        code: 'forbidden',
        message: 'LSP client leases are managed exclusively by the main process.'
      }
    }
  }
  if (
    method === 'lsp.syncDocument' &&
    event?.sender &&
    event.senderFrame !== undefined &&
    event.sender.mainFrame !== undefined &&
    event.senderFrame !== event.sender.mainFrame
  ) {
    return {
      id: method,
      ok: false,
      error: {
        code: 'forbidden',
        message: 'LSP document sync must originate from the top-level window frame.'
      }
    }
  }
  return null
}

export function resolveTrustedTopLevelLspSender(
  event: TrustedLspIpcInvokeEvent | undefined
): WebContents | undefined {
  const sender = event?.sender
  if (
    !sender ||
    typeof sender.isDestroyed !== 'function' ||
    typeof sender.getType !== 'function' ||
    !isFullTrustRendererSender(sender) ||
    (event.senderFrame !== undefined &&
      sender.mainFrame !== undefined &&
      event.senderFrame !== sender.mainFrame)
  ) {
    return undefined
  }
  return sender
}

/** Captures the caller's trusted WebContents document generation synchronously BEFORE the first `await`. */
export function captureRemoteLspSenderLease(
  event: TrustedLspIpcInvokeEvent | undefined,
  method: string,
  getUserDataPath: () => string,
  orderingContext?: { selector?: string; params?: unknown }
): CapturedRemoteLspSenderLease | null {
  const sender = method === 'lsp.syncDocument' ? resolveTrustedTopLevelLspSender(event) : undefined
  if (!sender) {
    return null
  }
  const state = ensureSenderState(sender, getUserDataPath)
  const capturedGeneration = state.generation
  const capturedClientInstanceId = state.clientInstanceId
  const turn = acquireSenderDocumentTurn(
    sender.id,
    orderingContext?.selector,
    orderingContext?.params
  )

  const isCurrent = (): boolean =>
    !state.destroyed &&
    !state.sender.isDestroyed() &&
    senderStates.get(state.sender.id) === state &&
    state.generation === capturedGeneration

  return {
    senderId: sender.id,
    generation: capturedGeneration,
    clientInstanceId: capturedClientInstanceId,
    isCurrent,
    waitTurn: turn.waitTurn,
    releaseTurn: turn.releaseTurn,
    assertCurrentForSend: () => {
      if (!isCurrent()) {
        turn.releaseTurn()
        throw new Error('Renderer document generation retired before LSP sync send.')
      }
    },
    stampBeforeDispatch: (canonicalEnvironmentId, rpcMethod, rawParams) => {
      if (hasPendingRetiredForEnvironment(canonicalEnvironmentId)) {
        flushPendingRetiredForEnvironment(state.getUserDataPath(), canonicalEnvironmentId)
      }
      if (rpcMethod !== 'lsp.syncDocument' || !isRecord(rawParams)) {
        return { ok: true, params: rawParams, releaseIfRetiredMidFlight: turn.releaseTurn }
      }
      if (!isCurrent()) {
        turn.releaseTurn()
        return {
          ok: false,
          response: {
            id: rpcMethod,
            ok: false,
            error: {
              code: 'client_lease_retired',
              message: 'Renderer document generation retired before LSP sync dispatch.'
            }
          }
        }
      }
      const createsOrMutatesLease = rawParams.syncKind === 'open' || rawParams.syncKind === 'change'
      if (createsOrMutatesLease) {
        state.environmentIds.add(canonicalEnvironmentId)
      }
      const cleaned = sanitizeInboundRemoteLspLeaseParams(rpcMethod, rawParams)
      return {
        ok: true,
        params: isRecord(cleaned)
          ? { ...cleaned, clientInstanceId: capturedClientInstanceId }
          : rawParams,
        releaseIfRetiredMidFlight: () => {
          turn.releaseTurn()
          if (createsOrMutatesLease && !isCurrent()) {
            dispatchRemoteLeaseRelease(
              state.getUserDataPath(),
              canonicalEnvironmentId,
              capturedClientInstanceId
            )
          }
        }
      }
    }
  }
}

/** Direct stamping helper retained for synchronous callers; async IPC handlers must use `captureRemoteLspSenderLease`. */
export function stampRemoteLspSyncSenderLease(
  sender: WebContents,
  environmentId: string,
  method: string,
  params: unknown,
  getUserDataPath: () => string
): unknown {
  if (method !== 'lsp.syncDocument' || !isRecord(params)) {
    return params
  }
  const decision = prepareRemoteLspOutboundDispatch(
    getUserDataPath(),
    environmentId,
    method,
    params,
    captureRemoteLspSenderLease({ sender }, method, getUserDataPath)
  )
  return decision.ok ? decision.params : sanitizeInboundRemoteLspLeaseParams(method, params)
}
