import { LSP_STALE_SAVE_VERSION_RUNTIME_CAPABILITY } from '../../../../shared/lsp/lsp-runtime-capabilities'
import type { LspSyncDocumentParams } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  ensureLocalRuntimeCapabilities,
  readLocalRuntimeCapabilitiesOrUnknown
} from '../hosts/capabilities/local-runtime-capabilities'
import { runtimeEnvironmentSupportsCapabilities } from '../rpc/compatibility/runtime-capability-proof'
import { peekRuntimeEnvironmentCapability } from '../rpc/compatibility/runtime-compatibility-cache'
import { HostRouteUnverifiableError } from '../rpc/calls/host-route-call'
import {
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

export async function recordAndGateLspDocumentSync(params: {
  openDocuments: LspOpenDocumentRegistry
  route: HostRoute
  syncParams: LspSyncDocumentParams
  syncOptions?: LspSyncDocumentCallOptions
  fence: HostIdentityFence
  customCheck?: (route: HostRoute) => boolean | Promise<boolean>
  onOpenOrClose: () => void
}): Promise<boolean> {
  const { openDocuments, route, syncParams, syncOptions, fence, customCheck, onOpenOrClose } =
    params
  const isStaleSave = isStaleLspSaveSync(openDocuments, route, syncParams, syncOptions)
  openDocuments.recordSync(
    route,
    syncParams,
    isStaleSave ? { ...syncOptions, isStaleSave: true } : syncOptions
  )
  if (syncParams.syncKind === 'open' || syncParams.syncKind === 'close') {
    onOpenOrClose()
  }
  if (!isStaleSave) {
    return true
  }
  return shouldDispatchStaleLspSave({
    route,
    documentUri: syncParams.documentUri,
    fence,
    openDocuments,
    customCheck
  })
}

export async function shouldDispatchStaleLspSave(params: {
  route: HostRoute
  documentUri: string
  fence: HostIdentityFence
  openDocuments: LspOpenDocumentRegistry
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
