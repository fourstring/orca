import { randomUUID } from 'node:crypto'
import type { WebContents } from 'electron'
import { callRuntimeEnvironment } from '../requests/runtime-environment-transport-routing'

type SenderRemoteLspState = {
  sender: WebContents
  clientInstanceId: string
  environmentIds: Set<string>
  getUserDataPath: () => string
}

const MAX_PENDING_RETIRED_PER_ENVIRONMENT = 64
const DESKTOP_PROCESS_NONCE = randomUUID()
const senderStates = new Map<number, SenderRemoteLspState>()
const pendingRetiredByEnvironment = new Map<string, Set<string>>()
let nextSenderGeneration = 1

function mintSenderInstanceId(senderId: number): string {
  return `desktop-sender:${DESKTOP_PROCESS_NONCE}:${senderId}:${nextSenderGeneration++}`
}

function enqueuePendingRetired(environmentId: string, clientInstanceId: string): void {
  let pending = pendingRetiredByEnvironment.get(environmentId)
  if (!pending) {
    pending = new Set<string>()
    pendingRetiredByEnvironment.set(environmentId, pending)
  }
  if (pending.size >= MAX_PENDING_RETIRED_PER_ENVIRONMENT) {
    const oldest = pending.values().next().value
    if (oldest !== undefined) {
      pending.delete(oldest)
    }
  }
  pending.add(clientInstanceId)
}

function dispatchRemoteLeaseRelease(
  userDataPath: string,
  environmentId: string,
  clientInstanceId: string
): void {
  void callRuntimeEnvironment(
    userDataPath,
    environmentId,
    'lsp.releaseClientLeases',
    { clientInstanceId },
    5_000,
    undefined,
    undefined,
    { background: true, wake: false }
  ).catch(() => {
    enqueuePendingRetired(environmentId, clientInstanceId)
  })
}

function flushPendingRetiredForEnvironment(userDataPath: string, environmentId: string): void {
  const pending = pendingRetiredByEnvironment.get(environmentId)
  if (!pending || pending.size === 0) {
    return
  }
  const batch = Array.from(pending)
  pending.clear()
  pendingRetiredByEnvironment.delete(environmentId)
  for (const retiredInstanceId of batch) {
    dispatchRemoteLeaseRelease(userDataPath, environmentId, retiredInstanceId)
  }
}

function retireSenderState(state: SenderRemoteLspState, destroyed: boolean): void {
  if (senderStates.get(state.sender.id) !== state) {
    return
  }
  const retiredInstanceId = state.clientInstanceId
  const touchedEnvironments = Array.from(state.environmentIds)
  state.environmentIds.clear()
  if (destroyed) {
    senderStates.delete(state.sender.id)
  } else {
    state.clientInstanceId = mintSenderInstanceId(state.sender.id)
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
  if (existing?.sender === sender) {
    existing.getUserDataPath = getUserDataPath
    return existing
  }
  if (existing) {
    retireSenderState(existing, true)
  }
  const state: SenderRemoteLspState = {
    sender,
    clientInstanceId: mintSenderInstanceId(sender.id),
    environmentIds: new Set<string>(),
    getUserDataPath
  }
  senderStates.set(sender.id, state)
  const onDocumentRetired = (): void => retireSenderState(state, false)
  sender.on('did-navigate', onDocumentRetired)
  sender.on('render-process-gone', onDocumentRetired)
  sender.once('destroyed', () => retireSenderState(state, true))
  return state
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Stamps an authenticated per-WebContents `clientInstanceId` on remote `lsp.syncDocument` calls so multiple desktop windows sharing one `orcad` transport connection get isolated LSP document leases. */
export function stampRemoteLspSyncSenderLease(
  sender: WebContents,
  environmentId: string,
  method: string,
  params: unknown,
  getUserDataPath: () => string
): unknown {
  if (pendingRetiredByEnvironment.has(environmentId)) {
    flushPendingRetiredForEnvironment(getUserDataPath(), environmentId)
  }
  if (method !== 'lsp.syncDocument' || !isRecord(params)) {
    return params
  }
  const state = ensureSenderState(sender, getUserDataPath)
  if (params.syncKind === 'open' || params.syncKind === 'change') {
    state.environmentIds.add(environmentId)
  }
  return {
    ...params,
    clientInstanceId: state.clientInstanceId
  }
}
