import type {
  LspSyncDocumentParams,
  LspTextDocumentContentChangeEvent
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { applyTextDocumentContentChanges } from './lsp-client-capabilities'
import type { TrackedOpenDocument } from './lsp-session-document-tracker'

export const DEFAULT_LSP_CLIENT_ID = 'default'

export type LspClientDocumentLease = {
  clientVersion: number
  text: string
  dirty: boolean
  seededPlaceholder?: boolean
}

export type SeededLspOpenDocument = LspSyncDocumentParams & {
  activeClientId?: string
  clientLeases?: [string, LspClientDocumentLease][]
}

export type OpenLeaseMutationResult = {
  doc: TrackedOpenDocument
  seq: number
  serverAction: 'version-reset' | 'full-change' | 'none'
}

export type ChangeLeaseMutationResult =
  | { duplicate: true }
  | {
      duplicate: false
      doc: TrackedOpenDocument | undefined
      seq: number
      version: number
      contentChanges: LspTextDocumentContentChangeEvent[]
    }

export type CloseLeaseMutationResult =
  | { kind: 'noop' }
  | { kind: 'retained' }
  | { kind: 'restored-survivor'; doc: TrackedOpenDocument; version: number; text: string }
  | { kind: 'closed' }

export function normalizeLspClientId(clientId: string | undefined): string {
  const trimmed = clientId?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_LSP_CLIENT_ID
}

export function matchesLspClientLeasePrefix(
  leaseClientId: string,
  clientIdOrPrefix: string
): boolean {
  const normalized = normalizeLspClientId(clientIdOrPrefix)
  return leaseClientId === normalized || leaseClientId.startsWith(`${normalized}\0`)
}

function adoptSeededPlaceholderIfRealClient(
  doc: TrackedOpenDocument,
  clientId: string,
  transferIntoClient?: boolean
): boolean {
  if (clientId === DEFAULT_LSP_CLIENT_ID || doc.clientLeases.size !== 1) {
    return false
  }
  const placeholder = doc.clientLeases.get(DEFAULT_LSP_CLIENT_ID)
  if (!placeholder?.seededPlaceholder) {
    return false
  }
  doc.clientLeases.delete(DEFAULT_LSP_CLIENT_ID)
  if (transferIntoClient && !doc.clientLeases.has(clientId)) {
    doc.clientLeases.set(clientId, {
      clientVersion: placeholder.clientVersion,
      text: placeholder.text,
      dirty: placeholder.dirty
    })
  }
  if (doc.activeClientId === DEFAULT_LSP_CLIENT_ID) {
    doc.activeClientId = clientId
  }
  return true
}

export function applyOpenWithClientLease(
  documents: Map<string, TrackedOpenDocument>,
  params: LspSyncDocumentParams,
  rawClientId: string | undefined,
  seq: number
): OpenLeaseMutationResult {
  const clientId = normalizeLspClientId(rawClientId)
  const incomingText = params.text ?? ''
  const previous = documents.get(params.documentUri)

  if (!previous) {
    const initialVersion = params.version ?? 1
    const doc: TrackedOpenDocument = {
      documentUri: params.documentUri,
      filePath: params.filePath,
      languageId: params.languageId,
      version: initialVersion,
      text: incomingText,
      isShadowDocument: Boolean(params.isShadowDocument),
      mutationSeq: seq,
      lastSentGeneration: 0,
      replayCoveredSeq: 0,
      activeClientId: clientId,
      clientLeases: new Map([
        [clientId, { clientVersion: initialVersion, text: incomingText, dirty: false }]
      ])
    }
    documents.set(params.documentUri, doc)
    return { doc, seq, serverAction: 'full-change' }
  }

  adoptSeededPlaceholderIfRealClient(previous, clientId)
  const isSoleOwnerReconnect =
    previous.clientLeases.size === 0 ||
    (previous.clientLeases.size === 1 && previous.clientLeases.has(clientId))

  if (isSoleOwnerReconnect) {
    const targetVersion = params.version ?? previous.version + 1
    const needsVersionReset = targetVersion <= previous.version
    previous.clientLeases.set(clientId, {
      clientVersion: targetVersion,
      text: incomingText,
      dirty: false
    })
    Object.assign(previous, {
      filePath: params.filePath,
      languageId: params.languageId,
      version: targetVersion,
      text: incomingText,
      isShadowDocument: Boolean(params.isShadowDocument),
      mutationSeq: seq,
      activeClientId: clientId
    })
    return {
      doc: previous,
      seq,
      serverAction: needsVersionReset ? 'version-reset' : 'full-change'
    }
  }

  previous.clientLeases.set(clientId, {
    clientVersion: params.version ?? 1,
    text: incomingText,
    dirty: false
  })
  return { doc: previous, seq, serverAction: 'none' }
}

export function applyChangeWithClientLease(
  documents: Map<string, TrackedOpenDocument>,
  params: LspSyncDocumentParams,
  rawClientId: string | undefined,
  nextSeq: () => number
): ChangeLeaseMutationResult {
  const clientId = normalizeLspClientId(rawClientId)
  const existing = documents.get(params.documentUri)
  const rawChanges =
    params.contentChanges ?? (params.text !== undefined ? [{ text: params.text }] : [])

  if (!existing) {
    return {
      duplicate: false,
      doc: undefined,
      seq: nextSeq(),
      version: params.version ?? 1,
      contentChanges: rawChanges
    }
  }

  adoptSeededPlaceholderIfRealClient(existing, clientId, true)

  let lease = existing.clientLeases.get(clientId)
  if (lease && params.version !== undefined && params.version <= lease.clientVersion) {
    return { duplicate: true }
  }

  const seq = nextSeq()
  if (!lease) {
    lease = { clientVersion: 0, text: existing.text, dirty: false }
    existing.clientLeases.set(clientId, lease)
  }

  const previousLeaseText = lease.text
  const nextClientVersion = params.version ?? lease.clientVersion + 1
  const nextLeaseText = applyTextDocumentContentChanges(previousLeaseText, rawChanges)
  lease.clientVersion = nextClientVersion
  lease.text = nextLeaseText
  lease.dirty = true

  const isSoleClient = existing.clientLeases.size === 1 && existing.activeClientId === clientId
  const canForwardIncremental =
    existing.activeClientId === clientId && existing.text === previousLeaseText

  const nextServerVersion =
    isSoleClient && (params.version === undefined || params.version > existing.version)
      ? (params.version ?? existing.version + 1)
      : Math.max(existing.version + 1, isSoleClient ? nextClientVersion : existing.version + 1)
  const serverChanges = canForwardIncremental ? rawChanges : [{ text: nextLeaseText }]

  existing.activeClientId = clientId
  existing.version = nextServerVersion
  existing.text = nextLeaseText
  existing.mutationSeq = seq

  return {
    duplicate: false,
    doc: existing,
    seq,
    version: nextServerVersion,
    contentChanges: serverChanges
  }
}

export type SaveLeaseMutationResult = {
  bumpedFullSync?: { version: number; text: string }
  stale?: boolean
  activeTextDiffers?: boolean
}

export function applySaveWithClientLease(
  documents: Map<string, TrackedOpenDocument>,
  params: LspSyncDocumentParams,
  rawClientId: string | undefined,
  nextSeq: () => number
): SaveLeaseMutationResult {
  const clientId = normalizeLspClientId(rawClientId)
  const existing = documents.get(params.documentUri)
  if (!existing) {
    return {}
  }
  adoptSeededPlaceholderIfRealClient(existing, clientId)
  const lease = existing.clientLeases.get(clientId)
  const effectiveSavedVersion = params.savedVersion ?? params.version
  const isStaleForClientLease = Boolean(
    lease &&
    effectiveSavedVersion !== undefined &&
    effectiveSavedVersion < lease.clientVersion &&
    (params.text === undefined || params.text !== lease.text)
  )
  if (lease && !isStaleForClientLease) {
    if (params.text !== undefined) {
      lease.text = params.text
    }
    lease.dirty = false
  }
  if (params.text === undefined) {
    return isStaleForClientLease ? { stale: true } : {}
  }
  for (const [otherId, otherLease] of existing.clientLeases) {
    if (otherId !== clientId && !otherLease.dirty) {
      otherLease.text = params.text
    }
  }
  const activeLease = existing.clientLeases.get(existing.activeClientId)
  if (!isStaleForClientLease && (existing.activeClientId === clientId || !activeLease?.dirty)) {
    const changed = existing.text !== params.text
    existing.activeClientId = clientId
    existing.text = params.text
    existing.mutationSeq = nextSeq()
    if (changed) {
      existing.version += 1
      return { bumpedFullSync: { version: existing.version, text: existing.text } }
    }
    return {}
  }
  return {
    stale: isStaleForClientLease,
    activeTextDiffers: existing.text !== params.text
  }
}

export function applyCloseWithClientLease(
  documents: Map<string, TrackedOpenDocument>,
  documentUri: string,
  rawClientId: string | undefined,
  nextSeq: () => number
): CloseLeaseMutationResult {
  const existing = documents.get(documentUri)
  if (!existing) {
    return { kind: 'noop' }
  }
  if (rawClientId === undefined && existing.clientLeases.size <= 1) {
    documents.delete(documentUri)
    return { kind: 'closed' }
  }
  const clientId = normalizeLspClientId(rawClientId)
  const adoptedSeed = adoptSeededPlaceholderIfRealClient(existing, clientId)
  const deletedOwn = existing.clientLeases.delete(clientId)
  if (!deletedOwn && !adoptedSeed) {
    return { kind: 'noop' }
  }
  if (existing.clientLeases.size === 0) {
    documents.delete(documentUri)
    return { kind: 'closed' }
  }

  let nextClientId = existing.activeClientId
  let nextLease = existing.clientLeases.get(nextClientId)
  if (!nextLease) {
    for (const [candidateId, candidateLease] of existing.clientLeases) {
      nextClientId = candidateId
      nextLease = candidateLease
      if (candidateLease.dirty) {
        break
      }
    }
  }
  if (!nextLease) {
    documents.delete(documentUri)
    return { kind: 'closed' }
  }
  existing.activeClientId = nextClientId
  if (existing.text !== nextLease.text) {
    existing.version += 1
    existing.text = nextLease.text
    existing.mutationSeq = nextSeq()
    return {
      kind: 'restored-survivor',
      doc: existing,
      version: existing.version,
      text: existing.text
    }
  }
  return { kind: 'retained' }
}
