import { randomBytes } from 'node:crypto'
import { formatLspDocumentStamp } from '../../../../shared/lsp/lsp-document-stamp'
import type {
  JsonRpcErrorObject,
  LspExpectedServerDocumentStamp
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { JsonRpcRemoteError } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import type { TrackedOpenDocument } from './lsp-session-document-tracker'

const PROCESS_STAMP_NONCE = randomBytes(6).toString('base64url')
const MAX_TRACKED_SERVER_VERSIONS = 32
const MAX_CLOSED_URI_HISTORY = 128
let nextStampCounter = 0

export type ClosedGenerationDocumentHistory = {
  gen: number
  lastText: string
  lastStamp?: string
  hadMultipleTexts: boolean
  hadAmbiguousInGen: boolean
  maxServerVersion: number
  usedServerVersions: Set<number>
  stampsByServerVersion: Map<number, string>
}

function mintOpaqueDocumentStamp(gen: number): string {
  nextStampCounter += 1
  return formatLspDocumentStamp(PROCESS_STAMP_NONCE, gen, nextStampCounter)
}

export function recordClosedDocumentGenerationHistory(
  historyByUri: Map<string, ClosedGenerationDocumentHistory>,
  doc: TrackedOpenDocument,
  evictedFloorByUri?: Map<string, { gen: number; maxServerVersion: number }>
): void {
  if (doc.lastSentGeneration <= 0) {
    return
  }
  const prev = historyByUri.get(doc.documentUri)
  const sameGen = prev?.gen === doc.lastSentGeneration
  const evictedPrev = evictedFloorByUri?.get(doc.documentUri)
  const evictedFloor =
    evictedPrev?.gen === doc.lastSentGeneration ? evictedPrev.maxServerVersion : 0
  const used = sameGen ? new Set(prev.usedServerVersions) : new Set<number>()
  const currentMaxWire = Math.max(doc.version, doc.maxWireVersionInGen ?? 0, evictedFloor)
  used.add(currentMaxWire)
  doc.sentStampsByServerVersion?.forEach((_stamp, ver) => used.add(ver))
  doc.collidedServerVersions?.forEach((ver) => used.add(ver))
  let maxServerVersion = sameGen ? Math.max(prev.maxServerVersion, currentMaxWire) : currentMaxWire
  for (const ver of used) {
    if (ver > maxServerVersion) {
      maxServerVersion = ver
    }
  }
  const currentText = doc.lastSentText ?? doc.text
  const hadMultipleTexts = Boolean(
    doc.hadTextMutationInGen ||
    evictedFloor > 0 ||
    (sameGen && (prev.hadMultipleTexts || prev.lastText !== currentText))
  )
  const hadAmbiguousInGen = Boolean(
    doc.hadAmbiguousResetOrSwitchInGen || evictedFloor > 0 || (sameGen && prev.hadAmbiguousInGen)
  )
  const stampsByServerVersion = sameGen
    ? new Map(prev.stampsByServerVersion)
    : new Map<number, string>()
  doc.sentStampsByServerVersion?.forEach((st, ver) => {
    if (!doc.collidedServerVersions?.has(ver)) {
      stampsByServerVersion.set(ver, st)
    }
  })
  historyByUri.delete(doc.documentUri)
  evictedFloorByUri?.delete(doc.documentUri)
  while (historyByUri.size >= MAX_CLOSED_URI_HISTORY) {
    const oldest = historyByUri.keys().next().value
    if (oldest === undefined) {
      break
    }
    const evicted = historyByUri.get(oldest)
    if (evicted && evictedFloorByUri) {
      const prevFloor = evictedFloorByUri.get(oldest)
      const maxVer =
        prevFloor?.gen === evicted.gen
          ? Math.max(prevFloor.maxServerVersion, evicted.maxServerVersion)
          : evicted.maxServerVersion
      evictedFloorByUri.set(oldest, { gen: evicted.gen, maxServerVersion: maxVer })
    }
    historyByUri.delete(oldest)
  }
  historyByUri.set(doc.documentUri, {
    gen: doc.lastSentGeneration,
    lastText: currentText,
    lastStamp: doc.lastSentStamp,
    hadMultipleTexts,
    hadAmbiguousInGen,
    maxServerVersion,
    usedServerVersions: used,
    stampsByServerVersion
  })
}

function hasDivergentSubmittedLeaseTexts(doc: TrackedOpenDocument): boolean {
  if (doc.clientLeases.size <= 1) {
    return false
  }
  let baseline: string | undefined
  for (const lease of doc.clientLeases.values()) {
    const submitted = lease.submittedText ?? lease.text
    if (baseline === undefined) {
      baseline = submitted
    } else if (submitted !== baseline) {
      return true
    }
  }
  return false
}

export function recordDeliveredDocumentState(
  doc: TrackedOpenDocument,
  params: {
    gen: number
    serverVersion: number
    text: string
    activeClientId: string
    isVersionReset?: boolean
    priorClosedInGen?: ClosedGenerationDocumentHistory
    evictedClosedFloorInGen?: number
  }
): void {
  const { gen, serverVersion, text, activeClientId, isVersionReset, priorClosedInGen } = params
  const evictedFloor = params.evictedClosedFloorInGen ?? 0
  if (doc.lastSentGeneration !== gen) {
    const prior = priorClosedInGen?.gen === gen ? priorClosedInGen : undefined
    const pureSameTextReopen = Boolean(
      prior &&
      evictedFloor <= 0 &&
      !prior.hadMultipleTexts &&
      !prior.hadAmbiguousInGen &&
      prior.lastText === text &&
      prior.lastStamp
    )
    doc.sentStampsByServerVersion = pureSameTextReopen
      ? new Map(prior!.stampsByServerVersion)
      : new Map()
    doc.collidedServerVersions =
      prior && !pureSameTextReopen ? new Set(prior.usedServerVersions) : new Set()
    const hadAmbiguousPrior = Boolean((prior && !pureSameTextReopen) || evictedFloor > 0)
    doc.hadAmbiguousResetOrSwitchInGen = hadAmbiguousPrior
    doc.hadTextMutationInGen = hadAmbiguousPrior
    const priorMax = Math.max(prior?.maxServerVersion ?? 0, evictedFloor)
    doc.maxWireVersionInGen = Math.max(priorMax, serverVersion)
    doc.minValidWireVersionInGen = hadAmbiguousPrior ? priorMax + 1 : serverVersion
    doc.lastDeliveredClientId = activeClientId
    doc.lastSentStamp = pureSameTextReopen ? prior!.lastStamp! : mintOpaqueDocumentStamp(gen)
  } else {
    doc.sentStampsByServerVersion ??= new Map()
    doc.collidedServerVersions ??= new Set()
    doc.maxWireVersionInGen = Math.max(doc.maxWireVersionInGen ?? 0, serverVersion)
    const textChanged = doc.lastSentText !== undefined && doc.lastSentText !== text
    if (textChanged) {
      doc.hadTextMutationInGen = true
    }
    const nextStamp =
      !doc.lastSentStamp || textChanged ? mintOpaqueDocumentStamp(gen) : doc.lastSentStamp
    if (isVersionReset) {
      for (const [oldVer, oldStamp] of Array.from(doc.sentStampsByServerVersion.entries())) {
        if (oldStamp !== nextStamp) {
          doc.collidedServerVersions.add(oldVer)
          doc.sentStampsByServerVersion.delete(oldVer)
          doc.hadAmbiguousResetOrSwitchInGen = true
        }
      }
      if (textChanged) {
        doc.hadAmbiguousResetOrSwitchInGen = true
      }
    }
    if (
      doc.lastDeliveredClientId !== undefined &&
      doc.lastDeliveredClientId !== activeClientId &&
      textChanged
    ) {
      doc.hadAmbiguousResetOrSwitchInGen = true
    }
    doc.lastSentStamp = nextStamp
    doc.lastDeliveredClientId = activeClientId
  }
  doc.lastSentGeneration = gen
  doc.lastSentSeq = doc.mutationSeq
  doc.lastSentText = text
  const prevStampForVer = doc.sentStampsByServerVersion!.get(serverVersion)
  if (prevStampForVer !== undefined && prevStampForVer !== doc.lastSentStamp) {
    doc.collidedServerVersions!.add(serverVersion)
    doc.sentStampsByServerVersion!.delete(serverVersion)
    doc.hadAmbiguousResetOrSwitchInGen = true
  }
  if (!doc.collidedServerVersions!.has(serverVersion)) {
    doc.sentStampsByServerVersion!.delete(serverVersion)
    if (doc.sentStampsByServerVersion!.size >= MAX_TRACKED_SERVER_VERSIONS) {
      const oldest = doc.sentStampsByServerVersion!.keys().next().value
      if (oldest !== undefined) {
        doc.sentStampsByServerVersion!.delete(oldest)
      }
    }
    doc.sentStampsByServerVersion!.set(serverVersion, doc.lastSentStamp!)
  }
}

export function attributeDiagnosticsPushForDocument(
  doc: TrackedOpenDocument | undefined,
  gen: number,
  lspVersion: number | undefined
): { serviceGeneration?: number; documentStamp?: string } {
  if (gen <= 0) {
    return {}
  }
  if (!doc || doc.lastSentGeneration !== gen || !doc.lastSentStamp) {
    return { serviceGeneration: gen }
  }
  if (typeof lspVersion === 'number') {
    if (
      (doc.minValidWireVersionInGen !== undefined && lspVersion < doc.minValidWireVersionInGen) ||
      doc.collidedServerVersions?.has(lspVersion)
    ) {
      return { serviceGeneration: gen }
    }
    const matchedStamp = doc.sentStampsByServerVersion?.get(lspVersion)
    return {
      serviceGeneration: gen,
      ...(matchedStamp ? { documentStamp: matchedStamp } : {})
    }
  }
  if (
    doc.lastSentSeq !== doc.mutationSeq ||
    doc.hadTextMutationInGen === true ||
    doc.hadAmbiguousResetOrSwitchInGen === true ||
    hasDivergentSubmittedLeaseTexts(doc)
  ) {
    return { serviceGeneration: gen }
  }
  return { serviceGeneration: gen, documentStamp: doc.lastSentStamp }
}

export function matchesDeliveredDocumentStamp(params: {
  doc: TrackedOpenDocument | undefined
  currentGeneration: number
  isLive: boolean
  expectedGeneration: number
  expectedStamp: string
}): boolean {
  const { doc, currentGeneration, isLive, expectedGeneration, expectedStamp } = params
  return Boolean(
    isLive &&
    currentGeneration > 0 &&
    currentGeneration === expectedGeneration &&
    doc &&
    doc.lastSentGeneration === currentGeneration &&
    doc.lastSentSeq === doc.mutationSeq &&
    doc.lastSentStamp === expectedStamp
  )
}

export const LSP_DOCUMENT_STAMP_MISMATCH_CODE = -32802

export function createDocumentStampMismatchError(
  currentServiceGeneration: number
): JsonRpcRemoteError {
  const errorObj: JsonRpcErrorObject = {
    code: LSP_DOCUMENT_STAMP_MISMATCH_CODE,
    message: 'LSP document state superseded on server',
    data: { reason: 'document_stamp_mismatch', serviceGeneration: currentServiceGeneration }
  }
  return new JsonRpcRemoteError(errorObj)
}

export async function executeStampFencedSessionRequest(params: {
  documentUri?: string
  expectedServerStamps?: readonly LspExpectedServerDocumentStamp[]
  sessionKey: string
  serverId: string
  currentGeneration: () => number
  matchesStamp: (uri: string, expectedGen: number, expectedStamp: string) => boolean
  invoke: () => Promise<unknown>
}): Promise<unknown> {
  const { documentUri, expectedServerStamps } = params
  if (!documentUri || !expectedServerStamps || expectedServerStamps.length === 0) {
    return params.invoke()
  }
  const expected =
    expectedServerStamps.find((item) => item.sessionKey === params.sessionKey) ??
    expectedServerStamps.find((item) => !item.sessionKey && item.serverId === params.serverId)
  if (!expected) {
    throw createDocumentStampMismatchError(params.currentGeneration())
  }
  if (!params.matchesStamp(documentUri, expected.serviceGeneration, expected.documentStamp)) {
    throw createDocumentStampMismatchError(params.currentGeneration())
  }
  const value = await params.invoke()
  if (!params.matchesStamp(documentUri, expected.serviceGeneration, expected.documentStamp)) {
    throw createDocumentStampMismatchError(params.currentGeneration())
  }
  return value
}
