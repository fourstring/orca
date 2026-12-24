import type {
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { createRuntimeRpcAbortError } from '../rpc/calls/abortable-runtime-environment-call'
import { HostRouteUnverifiableError } from '../rpc/calls/host-route-call'
import {
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { LspRequestCallOptions } from './lsp-cancellation-bridge'
import {
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistry
} from './lsp-open-document-registry'
import {
  raceWithAbortSignal,
  replaySingleTrackedLspOpenDocument,
  type LspReplayedDocumentCallback
} from './lsp-open-document-replay'
import type { LegacyPairSettlementContext } from './lsp-legacy-open-save-pairing'
import { registerClientLspEventSubscriber } from './lsp-single-document-resync'

export { registerClientLspEventSubscriber }

const MAX_SKIPPED_GENERATIONS = 2048

export class LspSyncSkippedBeforeSendError extends Error {
  constructor() {
    super('LSP document sync skipped before wire dispatch')
    this.name = 'LspSyncSkippedBeforeSendError'
  }
}

export class LspReplayStateMovedBeforeSendError extends Error {
  constructor() {
    super('LSP document state moved before replay wire dispatch')
    this.name = 'LspReplayStateMovedBeforeSendError'
  }
}

export type ReplayWireGuard = {
  expectedFence: HostIdentityFence
  expectedLeaseGeneration: number
  expectedTargetVersion: number
  expectedDirty: boolean
  expectedText: string | undefined
}

export type LspHostDocumentsReplayReport = {
  abortedOrFenceLost: boolean
  failedDocKeys: Set<string>
  dispatchedDocKeys: Set<string>
}

export type ClientDocumentSendQueue = {
  acquireTurn: (docKey: string) => { waitTurn: () => Promise<void>; releaseTurn: () => void }
  nextWireSendSeq: () => number
  markInitialOpenSkipped: (leaseGeneration: number) => void
  consumeInitialOpenSkipped: (leaseGeneration: number) => boolean
  clear: () => void
}

export function createClientDocumentSendQueue(): ClientDocumentSendQueue {
  const tails = new Map<string, Promise<void>>()
  const skippedInitialOpens = new Set<number>()
  let wireSendSeq = 0
  return {
    acquireTurn: (docKey: string) => {
      const prev = tails.get(docKey) ?? Promise.resolve()
      let resolveGate: (() => void) | null = null
      const gate = new Promise<void>((resolve) => {
        resolveGate = resolve
      })
      const current = prev.then(() => gate)
      tails.set(docKey, current)
      let released = false
      const releaseTurn = (): void => {
        if (!released) {
          released = true
          if (resolveGate) {
            resolveGate()
          }
          void current.then(() => {
            if (tails.get(docKey) === current) {
              tails.delete(docKey)
            }
          })
        }
      }
      return { waitTurn: () => prev, releaseTurn }
    },
    nextWireSendSeq: () => ++wireSendSeq,
    markInitialOpenSkipped: (leaseGeneration: number) => {
      if (skippedInitialOpens.size >= MAX_SKIPPED_GENERATIONS) {
        const oldest = skippedInitialOpens.values().next().value
        if (oldest !== undefined) {
          skippedInitialOpens.delete(oldest)
        }
      }
      skippedInitialOpens.add(leaseGeneration)
    },
    consumeInitialOpenSkipped: (leaseGeneration: number) =>
      skippedInitialOpens.delete(leaseGeneration),
    clear: () => {
      tails.clear()
      skippedInitialOpens.clear()
    }
  }
}

export async function dispatchQueuedReplayWireSync(deps: {
  sendQueue: ClientDocumentSendQueue
  openDocuments: LspOpenDocumentRegistry
  dispatchWireSync: (
    route: HostRoute,
    params: LspSyncDocumentParams,
    callOptions?: LspRequestCallOptions,
    preferNonBlocking?: boolean
  ) => Promise<LspSyncDocumentResult>
  route: HostRoute
  params: LspSyncDocumentParams
  callOptions?: LspRequestCallOptions
  replayGuard?: ReplayWireGuard
}): Promise<LspSyncDocumentResult> {
  const { sendQueue, openDocuments, dispatchWireSync, route, params, callOptions, replayGuard } =
    deps
  if (params.syncKind === 'await' || !replayGuard) {
    return dispatchWireSync(route, params, callOptions, true)
  }
  const abortSignal = callOptions?.preSendSignal ?? callOptions?.signal
  if (abortSignal?.aborted) {
    throw createRuntimeRpcAbortError()
  }
  if (!isHostIdentityFenceCurrent(replayGuard.expectedFence)) {
    throw new HostRouteUnverifiableError('lsp.syncDocument')
  }
  const turn = sendQueue.acquireTurn(makeTrackedLspDocumentKey(route, params.documentUri))
  try {
    await raceWithAbortSignal(turn.waitTurn(), abortSignal)
    if (abortSignal?.aborted) {
      throw createRuntimeRpcAbortError()
    }
    if (!isHostIdentityFenceCurrent(replayGuard.expectedFence)) {
      throw new HostRouteUnverifiableError('lsp.syncDocument')
    }
    return await dispatchWireSync(
      route,
      params,
      {
        ...callOptions,
        expectedFence: replayGuard.expectedFence,
        beforeWireSend: () => {
          if (abortSignal?.aborted) {
            throw createRuntimeRpcAbortError()
          }
          if (!isHostIdentityFenceCurrent(replayGuard.expectedFence)) {
            throw new HostRouteUnverifiableError('lsp.syncDocument')
          }
          const liveGen = openDocuments.getOpenGeneration(route, params.documentUri)
          const liveDoc = openDocuments.getDocument(route, params.documentUri)
          if (!liveDoc || liveGen !== replayGuard.expectedLeaseGeneration) {
            throw new LspSyncSkippedBeforeSendError()
          }
          const liveText = liveDoc.getText ? liveDoc.getText() : liveDoc.text
          if (
            liveDoc.version !== replayGuard.expectedTargetVersion ||
            Boolean(liveDoc.dirty) !== replayGuard.expectedDirty ||
            liveText !== replayGuard.expectedText
          ) {
            throw new LspReplayStateMovedBeforeSendError()
          }
          callOptions?.beforeWireSend?.()
          callOptions?.onWireDispatched?.(sendQueue.nextWireSendSeq())
          queueMicrotask(() => turn.releaseTurn())
        }
      },
      true
    )
  } finally {
    turn.releaseTurn()
  }
}

export async function replayTrackedLspOpenDocuments(params: {
  openDocuments: LspOpenDocumentRegistry
  route: HostRoute
  hostKey: string
  fence: HostIdentityFence
  pendingPassDocKeys?: Set<string>
  sendSync: (
    syncParams: LspSyncDocumentParams,
    guard?: ReplayWireGuard,
    onWireDispatched?: (wireSendSeq: number) => void
  ) => Promise<LspSyncDocumentResult>
  onResyncError?: (route: HostRoute, documentUri: string, error: unknown) => void
  onDocumentReplayed?: LspReplayedDocumentCallback
  pairCtx?: LegacyPairSettlementContext
  shouldSkipReplay?: (documentUri: string, leaseGeneration: number) => boolean
  isVersionAlreadyConfirmed?: (
    documentUri: string,
    leaseGeneration: number,
    version: number
  ) => boolean
  hasAuthoritativeSyncAtVersion?: (
    documentUri: string,
    leaseGeneration: number,
    version: number
  ) => boolean
  signal?: AbortSignal
}): Promise<LspHostDocumentsReplayReport> {
  const {
    openDocuments,
    route,
    hostKey,
    fence,
    sendSync,
    onResyncError,
    onDocumentReplayed,
    shouldSkipReplay,
    isVersionAlreadyConfirmed,
    hasAuthoritativeSyncAtVersion,
    pairCtx,
    pendingPassDocKeys,
    signal
  } = params
  const failedDocKeys = new Set<string>()
  const dispatchedDocKeys = new Set<string>()
  if (signal?.aborted || !isHostIdentityFenceCurrent(fence)) {
    pendingPassDocKeys?.clear()
    return { abortedOrFenceLost: true, failedDocKeys, dispatchedDocKeys }
  }
  const entries = openDocuments.getForHost(hostKey)
  if (pendingPassDocKeys) {
    pendingPassDocKeys.clear()
    for (const item of entries) {
      if (item.needsLeaseRebuild) {
        pendingPassDocKeys.add(makeTrackedLspDocumentKey(route, item.documentUri))
      }
    }
  }
  for (const entry of entries) {
    if (signal?.aborted || !isHostIdentityFenceCurrent(fence)) {
      pendingPassDocKeys?.clear()
      return { abortedOrFenceLost: true, failedDocKeys, dispatchedDocKeys }
    }
    const docKey = makeTrackedLspDocumentKey(route, entry.documentUri)
    const openGeneration = openDocuments.getOpenGeneration(route, entry.documentUri)
    if (openGeneration === undefined) {
      pendingPassDocKeys?.delete(docKey)
      continue
    }
    if (shouldSkipReplay?.(entry.documentUri, openGeneration)) {
      dispatchedDocKeys.add(docKey)
      pendingPassDocKeys?.delete(docKey)
      continue
    }
    try {
      const outcome = await replaySingleTrackedLspOpenDocument({
        openDocuments,
        route,
        documentUri: entry.documentUri,
        fence,
        sendSync,
        onDocumentReplayed,
        pairCtx,
        signal,
        ...(isVersionAlreadyConfirmed
          ? {
              isVersionAlreadyConfirmed: (gen, ver) =>
                isVersionAlreadyConfirmed(entry.documentUri, gen, ver)
            }
          : {}),
        ...(hasAuthoritativeSyncAtVersion
          ? {
              hasAuthoritativeSyncAtVersion: (gen, ver) =>
                hasAuthoritativeSyncAtVersion(entry.documentUri, gen, ver)
            }
          : {})
      })
      if (outcome === 'fence_lost') {
        return { abortedOrFenceLost: true, failedDocKeys, dispatchedDocKeys }
      }
      if (outcome === 'replayed') {
        dispatchedDocKeys.add(docKey)
      } else if (
        outcome === 'uncovered' &&
        openDocuments.getOpenGeneration(route, entry.documentUri) !== undefined
      ) {
        failedDocKeys.add(docKey)
      }
    } catch (error) {
      if (signal?.aborted || !isHostIdentityFenceCurrent(fence)) {
        return { abortedOrFenceLost: true, failedDocKeys, dispatchedDocKeys }
      }
      if (openDocuments.getOpenGeneration(route, entry.documentUri) !== undefined) {
        failedDocKeys.add(docKey)
        onResyncError?.(route, entry.documentUri, error)
      }
    } finally {
      pendingPassDocKeys?.delete(docKey)
    }
  }
  const abortedOrFenceLost = Boolean(signal?.aborted) || !isHostIdentityFenceCurrent(fence)
  return { abortedOrFenceLost, failedDocKeys, dispatchedDocKeys }
}
