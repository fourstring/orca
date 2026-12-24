import {
  captureHostIdentityFence,
  isHostIdentityContinued,
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { MutableHostRecoveryState } from './lsp-control-connection-watcher'
import type { LspDocumentSyncTracker } from './lsp-document-sync-tracker'
import { pruneClosedUncoveredDocs } from './lsp-host-recovery-epoch-helpers'
import {
  makeTrackedLspDocumentKey,
  type LspOpenDocumentRegistry
} from './lsp-open-document-registry'

export type PostRecoveryCatchUpTarget = {
  documentUri: string
  leaseGeneration: number
  version: number
  dirty: boolean
  text: string
  epoch: number
  fence: HostIdentityFence
}

export function noteSuppressedRecoverySyncTarget(params: {
  state: MutableHostRecoveryState
  route: HostRoute
  documentUri: string
  leaseGeneration: number
  version: number
  dirty: boolean
  text: string
  fence: HostIdentityFence
}): void {
  if (!isHostIdentityContinued(params.state.baselineFence)) {
    return
  }
  const docKey = makeTrackedLspDocumentKey(params.route, params.documentUri)
  params.state.uncoveredDocKeys.add(docKey)
  params.state.postRecoveryCatchUpByDocKey.set(docKey, {
    documentUri: params.documentUri,
    leaseGeneration: params.leaseGeneration,
    version: params.version,
    dirty: params.dirty,
    text: params.text,
    epoch: params.state.leaseDropEpoch,
    fence: params.fence
  })
}

export function consumeAttemptedRecoveryCatchUpTarget(
  state: MutableHostRecoveryState,
  docKey: string,
  leaseGeneration: number,
  attemptedVersion: number
): void {
  const existing = state.postRecoveryCatchUpByDocKey.get(docKey)
  if (
    existing &&
    existing.leaseGeneration === leaseGeneration &&
    existing.version <= attemptedVersion
  ) {
    state.postRecoveryCatchUpByDocKey.delete(docKey)
  }
}

export function clearSupersededRecoveryTargets(
  state: MutableHostRecoveryState | undefined,
  docKey: string,
  activeLeaseGeneration?: number,
  activeVersion?: number
): void {
  if (!state) {
    return
  }
  state.legacyOpenSaveByDocKey.delete(docKey)
  const existing = state.postRecoveryCatchUpByDocKey.get(docKey)
  if (
    existing &&
    (activeLeaseGeneration === undefined ||
      existing.leaseGeneration !== activeLeaseGeneration ||
      activeVersion === undefined ||
      existing.version !== activeVersion)
  ) {
    state.postRecoveryCatchUpByDocKey.delete(docKey)
  }
}

function isCatchUpTargetStillEligible(
  state: MutableHostRecoveryState,
  openDocuments: LspOpenDocumentRegistry,
  docKey: string,
  target: PostRecoveryCatchUpTarget
): boolean {
  if (target.epoch !== state.leaseDropEpoch || !isHostIdentityFenceCurrent(target.fence)) {
    return false
  }
  if (
    openDocuments.getOpenGeneration(state.route, target.documentUri) !== target.leaseGeneration ||
    !state.uncoveredDocKeys.has(docKey)
  ) {
    return false
  }
  const liveDoc = openDocuments.getDocument(state.route, target.documentUri)
  if (
    !liveDoc?.needsLeaseRebuild ||
    liveDoc.version !== target.version ||
    Boolean(liveDoc.dirty) !== target.dirty
  ) {
    return false
  }
  const liveText = liveDoc.getText ? liveDoc.getText() : liveDoc.text
  return liveText === target.text
}

export function hasPendingSuppressedCatchUpForVersion(
  state: MutableHostRecoveryState,
  openDocuments: LspOpenDocumentRegistry,
  documentUri: string,
  leaseGeneration: number,
  version: number
): boolean {
  const docKey = makeTrackedLspDocumentKey(state.route, documentUri)
  const target = state.postRecoveryCatchUpByDocKey.get(docKey)
  return Boolean(
    target &&
    target.leaseGeneration === leaseGeneration &&
    target.version === version &&
    isCatchUpTargetStillEligible(state, openDocuments, docKey, target)
  )
}

export function collectDeferredRecoveryDocKeys(
  state: MutableHostRecoveryState,
  openDocuments: LspOpenDocumentRegistry
): Set<string> {
  const deferred = new Set<string>()
  state.postRecoveryCatchUpByDocKey.forEach((target, docKey) => {
    if (isCatchUpTargetStillEligible(state, openDocuments, docKey, target)) {
      deferred.add(docKey)
    }
  })
  state.legacyOpenSaveByDocKey.forEach((pair, docKey) => {
    const { open, save } = pair
    if (
      open.settledSyncedSessions !== undefined &&
      save !== undefined &&
      save.settledSyncedSessions === undefined &&
      open.epoch === state.leaseDropEpoch &&
      save.epoch === state.leaseDropEpoch &&
      isHostIdentityFenceCurrent(open.fence) &&
      isHostIdentityFenceCurrent(save.fence) &&
      openDocuments.getOpenGeneration(state.route, pair.documentUri) === open.leaseGeneration
    ) {
      const doc = openDocuments.getDocument(state.route, pair.documentUri)
      const text = doc ? (doc.getText ? doc.getText() : doc.text) : undefined
      if (
        doc?.needsLeaseRebuild &&
        !doc.dirty &&
        doc.version === save.targetVersion &&
        text === save.text
      ) {
        deferred.add(docKey)
      }
    }
  })
  return deferred
}

export function settleDeferredDocAfterCatchUp(params: {
  state: MutableHostRecoveryState
  isStateActive: () => boolean
  isHostRecovering: () => boolean
  openDocuments: LspOpenDocumentRegistry
  syncTracker: LspDocumentSyncTracker
  onHostReconnected: (route: HostRoute) => void
  docKey: string
  documentUri: string
  leaseGeneration: number
  expectedVersion: number
  targetEpoch: number
}): void {
  const { state } = params
  if (
    !params.isStateActive() ||
    params.isHostRecovering() ||
    params.targetEpoch !== state.leaseDropEpoch ||
    !isHostIdentityContinued(state.baselineFence)
  ) {
    return
  }
  const curGen = params.openDocuments.getOpenGeneration(state.route, params.documentUri)
  const curDoc = params.openDocuments.getDocument(state.route, params.documentUri)
  if (!curDoc || curGen === undefined) {
    state.uncoveredDocKeys.delete(params.docKey)
  } else if (
    curGen === params.leaseGeneration &&
    curDoc.version === params.expectedVersion &&
    curDoc.needsLeaseRebuild
  ) {
    params.syncTracker.markDocumentSyncUnconfirmed(
      state.route,
      params.documentUri,
      params.leaseGeneration,
      params.expectedVersion
    )
  }
  pruneClosedUncoveredDocs(state, params.openDocuments)
  if (
    state.uncoveredDocKeys.size === 0 &&
    state.coveredDropEpoch < state.leaseDropEpoch &&
    state.readyDropEpoch >= state.leaseDropEpoch
  ) {
    state.coveredDropEpoch = state.leaseDropEpoch
    state.lastCoveredFence = captureHostIdentityFence(state.route)
    state.lastTerminalAttempt = null
    params.onHostReconnected(state.route)
  }
}

export function flushPostRecoveryCatchUpTargets(params: {
  state: MutableHostRecoveryState
  isStateActive: () => boolean
  isHostRecovering: () => boolean
  invalidateHost: () => void
  openDocuments: LspOpenDocumentRegistry
  syncTracker: LspDocumentSyncTracker
  resyncTrackedDocument: (
    route: HostRoute,
    documentUri: string,
    opts: { leaseGeneration: number; expectedVersion: number }
  ) => Promise<void>
  onResyncError?: (route: HostRoute, documentUri: string, error: unknown) => void
  onHostReconnected: (route: HostRoute) => void
}): void {
  const { state } = params
  if (
    !params.isStateActive() ||
    params.isHostRecovering() ||
    state.postRecoveryCatchUpByDocKey.size === 0
  ) {
    return
  }
  if (!isHostIdentityContinued(state.baselineFence)) {
    params.invalidateHost()
    return
  }
  const pending = Array.from(state.postRecoveryCatchUpByDocKey.entries())
  state.postRecoveryCatchUpByDocKey.clear()
  for (const [docKey, target] of pending) {
    if (!isCatchUpTargetStillEligible(state, params.openDocuments, docKey, target)) {
      continue
    }
    void params
      .resyncTrackedDocument(state.route, target.documentUri, {
        leaseGeneration: target.leaseGeneration,
        expectedVersion: target.version
      })
      .catch((err) => {
        params.onResyncError?.(state.route, target.documentUri, err)
      })
      .finally(() => {
        settleDeferredDocAfterCatchUp({
          state,
          isStateActive: params.isStateActive,
          isHostRecovering: params.isHostRecovering,
          openDocuments: params.openDocuments,
          syncTracker: params.syncTracker,
          onHostReconnected: params.onHostReconnected,
          docKey,
          documentUri: target.documentUri,
          leaseGeneration: target.leaseGeneration,
          expectedVersion: target.version,
          targetEpoch: target.epoch
        })
      })
  }
}
