import type {
  LspSyncDocumentParams,
  LspSyncDocumentResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  isHostIdentityFenceCurrent,
  type HostIdentityFence
} from '../rpc/environment-revisions/host-identity-fence'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { LspOpenDocumentRegistry } from './lsp-open-document-registry'

export async function replayTrackedLspOpenDocuments(params: {
  openDocuments: LspOpenDocumentRegistry
  route: HostRoute
  hostKey: string
  fence: HostIdentityFence
  sendSync: (syncParams: LspSyncDocumentParams) => Promise<LspSyncDocumentResult>
  onResyncError?: (route: HostRoute, documentUri: string, error: unknown) => void
}): Promise<boolean> {
  const { openDocuments, route, hostKey, fence, sendSync, onResyncError } = params
  if (!isHostIdentityFenceCurrent(fence)) {
    return false
  }
  const entries = openDocuments.getForHost(hostKey)
  for (const entry of entries) {
    if (!isHostIdentityFenceCurrent(fence)) {
      return false
    }
    const current = openDocuments.getDocument(route, entry.documentUri)
    const openGeneration = openDocuments.getOpenGeneration(route, entry.documentUri)
    if (!current || openGeneration === undefined) {
      continue
    }
    try {
      if (!current.dirty) {
        await sendSync(openDocuments.buildReplayOpenParams(current))
        continue
      }
      // Re-open one version below live, then send a full change so server leases stay dirty.
      const openVersion = Math.max(0, current.version - 1)
      await sendSync(openDocuments.buildReplayOpenParams(current, openVersion))
      if (!isHostIdentityFenceCurrent(fence)) {
        return false
      }
      const latest = openDocuments.getDocument(route, current.documentUri)
      if (
        !latest ||
        !latest.dirty ||
        openDocuments.getOpenGeneration(route, current.documentUri) !== openGeneration ||
        (current.version > 0 && latest.version <= openVersion)
      ) {
        continue
      }
      await sendSync(openDocuments.buildReplayDirtyChangeParams(latest, openVersion))
    } catch (error) {
      if (!isHostIdentityFenceCurrent(fence)) {
        return false
      }
      onResyncError?.(route, entry.documentUri, error)
    }
  }
  return isHostIdentityFenceCurrent(fence)
}
