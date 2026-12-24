import {
  LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY,
  LSP_STALE_SAVE_VERSION_RUNTIME_CAPABILITY
} from '../../../../shared/lsp/lsp-runtime-capabilities'
import { REMOTE_RUNTIME_SHARED_CONTROL_CAPABILITY } from '../../../../shared/remote-runtime/protocol/host-runtime-capabilities'
import { pairingEnvironmentId } from '../../../../shared/remote-runtime/relay/relayed-wsl-host-id'
import type {
  LspServerPushEvent,
  LspSyncDocumentParams
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  ensureLocalRuntimeCapabilities,
  readLocalRuntimeCapabilitiesOrUnknown
} from '../hosts/capabilities/local-runtime-capabilities'
import { runtimeEnvironmentSupportsCapabilities } from '../rpc/compatibility/runtime-capability-proof'
import { peekRuntimeEnvironmentCapability } from '../rpc/compatibility/runtime-compatibility-cache'
import { HostRouteUnverifiableError } from '../rpc/calls/host-route-call'
import {
  captureHostIdentityFence,
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type {
  LspOpenDocumentRegistry,
  LspSyncDocumentCallOptions
} from './lsp-open-document-registry'

export function isStaleLspSaveSync(
  openDocuments: LspOpenDocumentRegistry,
  route: HostRoute,
  params: LspSyncDocumentParams,
  syncOptions?: LspSyncDocumentCallOptions
): boolean {
  if (params.syncKind !== 'save') {
    return false
  }
  const existing = openDocuments.getDocument(route, params.documentUri)
  const effectiveSavedVersion = params.savedVersion ?? params.version
  return (
    syncOptions?.isStaleSave === true ||
    (existing !== undefined &&
      effectiveSavedVersion !== undefined &&
      effectiveSavedVersion < existing.version)
  )
}

export function peekClientStaleSaveSupport(
  route: HostRoute,
  customCheck?: (route: HostRoute) => boolean | Promise<boolean>
): boolean | null {
  if (customCheck) {
    const result = customCheck(route)
    return typeof result === 'boolean' ? result : null
  }
  return peekRouteSupportsStaleSaveVersion(route)
}

export type LspRecordedDocumentSyncDecision = {
  shouldSend: boolean
  leaseGeneration: number | undefined
  sentVersion: number
  rejectedByGeneration: boolean
}

export async function recordAndGateLspDocumentSync(params: {
  openDocuments: LspOpenDocumentRegistry
  route: HostRoute
  syncParams: LspSyncDocumentParams
  syncOptions?: LspSyncDocumentCallOptions
  fence: HostIdentityFence
  customCheck?: (route: HostRoute) => boolean | Promise<boolean>
  onOpenOrClose: () => void
}): Promise<LspRecordedDocumentSyncDecision> {
  const { openDocuments, route, syncParams, syncOptions, fence, customCheck, onOpenOrClose } =
    params
  const isStaleSave = isStaleLspSaveSync(openDocuments, route, syncParams, syncOptions)
  const recorded = openDocuments.recordSync(
    route,
    syncParams,
    isStaleSave ? { ...syncOptions, isStaleSave: true } : syncOptions
  )
  if (!recorded.accepted) {
    return {
      shouldSend: false,
      leaseGeneration: recorded.leaseGeneration,
      sentVersion: recorded.sentVersion,
      rejectedByGeneration: true
    }
  }
  if (syncParams.syncKind === 'open' || syncParams.syncKind === 'close') {
    onOpenOrClose()
  }
  if (!isStaleSave) {
    return {
      shouldSend: true,
      leaseGeneration: recorded.leaseGeneration,
      sentVersion: recorded.sentVersion,
      rejectedByGeneration: false
    }
  }
  const shouldSend = await shouldDispatchStaleLspSave({
    route,
    documentUri: syncParams.documentUri,
    fence,
    openDocuments,
    expectedLeaseGeneration: recorded.leaseGeneration,
    customCheck
  })
  return {
    shouldSend,
    leaseGeneration: recorded.leaseGeneration,
    sentVersion: recorded.sentVersion,
    rejectedByGeneration: false
  }
}

export async function shouldDispatchStaleLspSave(params: {
  route: HostRoute
  documentUri: string
  fence: HostIdentityFence
  openDocuments: LspOpenDocumentRegistry
  expectedLeaseGeneration?: number
  customCheck?: (route: HostRoute) => boolean | Promise<boolean>
}): Promise<boolean> {
  const supported = params.customCheck
    ? await params.customCheck(params.route)
    : await resolveRouteSupportsStaleSaveVersion(params.route)
  if (!supported) {
    return false
  }
  if (!isHostIdentityFenceCurrent(params.fence)) {
    throw new HostRouteUnverifiableError('lsp.syncDocument')
  }
  if (
    params.expectedLeaseGeneration !== undefined &&
    params.openDocuments.getOpenGeneration(params.route, params.documentUri) !==
      params.expectedLeaseGeneration
  ) {
    return false
  }
  return params.openDocuments.getDocument(params.route, params.documentUri) !== undefined
}

/** Synchronous cached verdict for whether `route`'s runtime honors `savedVersion`; null when unprobed/stale. */
export function peekRouteSupportsStaleSaveVersion(route: HostRoute): boolean | null {
  if (route.target.kind === 'environment') {
    const cached = peekRuntimeEnvironmentCapability(
      route.target.environmentId,
      LSP_STALE_SAVE_VERSION_RUNTIME_CAPABILITY
    )
    return cached === undefined ? null : cached
  }
  const localCapabilities = readLocalRuntimeCapabilitiesOrUnknown()
  return localCapabilities === null
    ? null
    : localCapabilities.includes(LSP_STALE_SAVE_VERSION_RUNTIME_CAPABILITY)
}

/** Resolves whether `route`'s runtime advertises stale-save-version protection; unknown or failed probes fail closed. */
export async function resolveRouteSupportsStaleSaveVersion(route: HostRoute): Promise<boolean> {
  const cached = peekRouteSupportsStaleSaveVersion(route)
  if (cached !== null) {
    return cached
  }
  if (route.target.kind === 'environment') {
    const [supported] = await runtimeEnvironmentSupportsCapabilities(
      route.target.environmentId,
      [LSP_STALE_SAVE_VERSION_RUNTIME_CAPABILITY],
      undefined,
      [LSP_STALE_SAVE_VERSION_RUNTIME_CAPABILITY]
    ).catch(() => [false])
    return supported === true
  }
  return (
    (await ensureLocalRuntimeCapabilities())?.includes(
      LSP_STALE_SAVE_VERSION_RUNTIME_CAPABILITY
    ) === true
  )
}

export function peekRouteSupportsPerServerDocumentSync(
  route: HostRoute,
  customCheck?: (route: HostRoute) => boolean | Promise<boolean>
): boolean | null {
  if (customCheck) {
    const result = customCheck(route)
    return typeof result === 'boolean' ? result : null
  }
  if (route.target.kind === 'environment') {
    const cached = peekRuntimeEnvironmentCapability(
      route.target.environmentId,
      LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY
    )
    return cached === undefined ? null : cached
  }
  const localCapabilities = readLocalRuntimeCapabilitiesOrUnknown()
  return localCapabilities === null
    ? null
    : localCapabilities.includes(LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY)
}

export async function resolveRouteSupportsPerServerDocumentSync(
  route: HostRoute,
  customCheck?: (route: HostRoute) => boolean | Promise<boolean>
): Promise<boolean> {
  return (await resolveRoutePerServerDocumentSyncOutcome(route, customCheck)) === 'supported'
}

export async function resolveRoutePerServerDocumentSyncOutcome(
  route: HostRoute,
  customCheck?: (route: HostRoute) => boolean | Promise<boolean>
): Promise<'supported' | 'unsupported' | 'probe_failed'> {
  if (customCheck) {
    try {
      return (await customCheck(route)) === true ? 'supported' : 'unsupported'
    } catch {
      return 'probe_failed'
    }
  }
  const cached = peekRouteSupportsPerServerDocumentSync(route)
  if (cached !== null) {
    return cached ? 'supported' : 'unsupported'
  }
  if (route.target.kind === 'environment') {
    try {
      const [supported] = await runtimeEnvironmentSupportsCapabilities(
        route.target.environmentId,
        [LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY],
        undefined,
        [LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY]
      )
      return supported === true ? 'supported' : 'unsupported'
    } catch {
      return 'probe_failed'
    }
  }
  try {
    const caps = await ensureLocalRuntimeCapabilities()
    return caps?.includes(LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY)
      ? 'supported'
      : 'unsupported'
  } catch {
    return 'probe_failed'
  }
}

/** Cached verdict for whether `route` keeps persistent transport leases across RPC calls (`false` on legacy one-shot servers). */
export function peekRouteSupportsPersistentControlLeases(route: HostRoute): boolean | null {
  if (route.target.kind !== 'environment') {
    return true
  }
  const controlEnvId = pairingEnvironmentId(route.target.environmentId)
  const cached = peekRuntimeEnvironmentCapability(
    controlEnvId,
    REMOTE_RUNTIME_SHARED_CONTROL_CAPABILITY
  )
  return cached === undefined ? null : cached
}

export function notifyFencedReconnectedListeners(
  route: HostRoute,
  listeners: ReadonlySet<(route: HostRoute) => void>
): void {
  const fence = captureHostIdentityFence(route)
  for (const listener of Array.from(listeners)) {
    if (!isHostIdentityFenceCurrent(fence)) {
      return
    }
    listener(route)
  }
}

export function resetInvalidatedClientHostCaches(params: {
  hostKey: string
  route?: HostRoute
  sessionStore: { clearHost: (hostKey: string) => void }
  openDocuments: { clearHost: (hostKey: string) => void }
  syncTracker: { markHostInvalidated: (hostKey: string, route?: HostRoute) => void }
  observedSessionReceiptHosts: Set<string>
  observedLegacyBatchHosts: Set<string>
}): void {
  params.sessionStore.clearHost(params.hostKey)
  params.openDocuments.clearHost(params.hostKey)
  params.syncTracker.markHostInvalidated(params.hostKey, params.route)
  params.observedSessionReceiptHosts.delete(params.hostKey)
  params.observedLegacyBatchHosts.delete(params.hostKey)
}

export function broadcastClientPushEvent(params: {
  route: HostRoute
  hostKey: string
  event: LspServerPushEvent
  sessionStore: { applyPushEvent: (hostKey: string, event: LspServerPushEvent) => void }
  syncTracker: {
    handlePushEvent: (route: HostRoute, hostKey: string, event: LspServerPushEvent) => void
  }
  eventListeners: ReadonlySet<{
    hostKey: string | null
    listener: (event: LspServerPushEvent, route: HostRoute) => void
  }>
}): void {
  params.sessionStore.applyPushEvent(params.hostKey, params.event)
  params.syncTracker.handlePushEvent(params.route, params.hostKey, params.event)
  for (const entry of Array.from(params.eventListeners)) {
    if (entry.hostKey === null || entry.hostKey === params.hostKey) {
      entry.listener(params.event, params.route)
    }
  }
}
