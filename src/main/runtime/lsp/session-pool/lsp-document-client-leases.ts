import type {
  LspSyncDocumentParams,
  LspTextDocumentContentChangeEvent
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { applyTextDocumentContentChanges } from './lsp-client-capabilities'
import {
  applyCloseWithClientLease,
  applySaveWithClientLease,
  evaluateClientLeaseContentSync
} from './lsp-document-client-lease-settlement'
import type { TrackedOpenDocument } from './lsp-session-document-tracker'

export { applyCloseWithClientLease, applySaveWithClientLease, evaluateClientLeaseContentSync }

export const DEFAULT_LSP_CLIENT_ID = 'default'

export type LspClientDocumentLease = {
  clientVersion: number
  text: string
  /** Preserves this client's own submitted text when another client's save updates clean `text`. */
  submittedText?: string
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

export type SaveLeaseMutationResult = {
  bumpedFullSync?: { version: number; text: string }
  stale?: boolean
  activeTextDiffers?: boolean
  ignored?: boolean
}

export function normalizeLspClientId(clientId: string | undefined): string {
  const trimmed = clientId?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : DEFAULT_LSP_CLIENT_ID
}

function findLastFullDocumentChangeIndex(
  changes: readonly LspTextDocumentContentChangeEvent[]
): number {
  for (let idx = changes.length - 1; idx >= 0; idx -= 1) {
    const item = changes[idx]
    if (item && (!('range' in item) || item.range === undefined)) {
      return idx
    }
  }
  return -1
}

export function isStaleSaveForClientLease(
  lease: LspClientDocumentLease,
  params: LspSyncDocumentParams
): boolean {
  const ownLeaseText = lease.submittedText ?? lease.text
  const effectiveSavedVersion = params.savedVersion ?? params.version
  if (effectiveSavedVersion === undefined) {
    return false
  }
  if (effectiveSavedVersion < lease.clientVersion) {
    return params.text === undefined || params.text !== ownLeaseText
  }
  return (
    params.savedVersion !== undefined &&
    params.savedVersion === lease.clientVersion &&
    params.text !== undefined &&
    params.text !== ownLeaseText
  )
}

export function matchesLspClientLeasePrefix(
  leaseClientId: string,
  clientIdOrPrefix: string
): boolean {
  const normalized = normalizeLspClientId(clientIdOrPrefix)
  return leaseClientId === normalized || leaseClientId.startsWith(`${normalized}\0`)
}

export function adoptSeededPlaceholderIfRealClient(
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
      lastSentSeq: 0,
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
    const existingLease = previous.clientLeases.get(clientId)
    const targetVersion = params.version ?? previous.version + 1
    if (
      rawClientId !== undefined &&
      previous.lastSentGeneration > 0 &&
      previous.text === incomingText &&
      previous.lastSentText === incomingText &&
      previous.lastSentSeq === previous.mutationSeq &&
      !existingLease?.dirty &&
      (targetVersion === previous.version || targetVersion === existingLease?.clientVersion)
    ) {
      Object.assign(previous, {
        filePath: params.filePath,
        languageId: params.languageId,
        isShadowDocument: Boolean(params.isShadowDocument),
        activeClientId: clientId
      })
      previous.clientLeases.set(clientId, {
        clientVersion: targetVersion,
        text: incomingText,
        dirty: false
      })
      return { doc: previous, seq: previous.mutationSeq, serverAction: 'none' }
    }
    const needsVersionReset = targetVersion <= previous.version
    Object.assign(previous, {
      filePath: params.filePath,
      languageId: params.languageId,
      version: targetVersion,
      text: incomingText,
      isShadowDocument: Boolean(params.isShadowDocument),
      mutationSeq: seq,
      activeClientId: clientId
    })
    previous.clientLeases.set(clientId, {
      clientVersion: targetVersion,
      text: incomingText,
      dirty: false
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
  const lastFullIndex = findLastFullDocumentChangeIndex(rawChanges)
  const incomingFullText =
    lastFullIndex >= 0
      ? applyTextDocumentContentChanges('', rawChanges.slice(lastFullIndex))
      : undefined
  if (lease && params.version !== undefined) {
    if (params.version < lease.clientVersion) {
      return { duplicate: true }
    }
    if (params.version === lease.clientVersion) {
      const ownText = lease.submittedText ?? lease.text
      const alreadyConverged =
        incomingFullText !== undefined &&
        ownText === incomingFullText &&
        lease.dirty &&
        existing.activeClientId === clientId &&
        existing.text === incomingFullText
      if (incomingFullText === undefined || alreadyConverged) {
        return { duplicate: true }
      }
    }
  }
  let nextClientVersion: number
  let nextLeaseText: string
  let previousLeaseText: string | undefined
  if (!lease) {
    if (incomingFullText === undefined) {
      return {
        duplicate: false,
        doc: undefined,
        seq: existing.mutationSeq,
        version: params.version ?? 1,
        contentChanges: []
      }
    }
    nextClientVersion = params.version ?? 1
    nextLeaseText = incomingFullText
    lease = { clientVersion: nextClientVersion, text: nextLeaseText, dirty: true }
    existing.clientLeases.set(clientId, lease)
  } else {
    previousLeaseText = lease.submittedText ?? lease.text
    nextClientVersion = params.version ?? lease.clientVersion + 1
    nextLeaseText =
      incomingFullText ?? applyTextDocumentContentChanges(previousLeaseText, rawChanges)
    lease.clientVersion = nextClientVersion
    lease.text = nextLeaseText
    delete lease.submittedText
    lease.dirty = true
  }
  const seq = nextSeq()

  const isSoleClient = existing.clientLeases.size === 1 && existing.activeClientId === clientId
  const canForwardIncremental =
    incomingFullText === undefined &&
    previousLeaseText !== undefined &&
    existing.activeClientId === clientId &&
    existing.text === previousLeaseText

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
