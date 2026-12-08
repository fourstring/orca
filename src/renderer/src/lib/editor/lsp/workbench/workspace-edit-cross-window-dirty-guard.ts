import { toRuntimeExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import { isOrcaWindowId } from '../../../../../../shared/multi-window/window-descriptor-types'
import type { LspDocumentChange } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { shortcutPlatform } from '@/app-shell/chrome/app-window-chrome'
import type { HostRoute } from '@/runtime/rpc/targets/runtime-client-target'
import { callWindowRpc } from '@/window-bus/window-bus-client'
import { useWindowTopologyStore } from '@/window-bus/window-topology-store'
import type { LspModelContext } from '../monaco-bridge/lsp-model-context-store'
import { normalizeLspUriForMatch } from '../monaco-bridge/lsp-monaco-protocol-codec'

const DIRTY_LEASE_RPC_NAMESPACE = 'dirtyBufferLease'

type RawDirtyLeaseEntry = {
  readonly comparableKey: string
  readonly ownerWindowId: string
  readonly filePath: string
  readonly relativePath: string
}

function stripTrailingSlash(value: string): string {
  return value.length > 1 ? value.replace(/\/+$/, '') : value
}

function isSameOrDescendantKey(candidateKey: string, ancestorKey: string): boolean {
  return candidateKey === ancestorKey || candidateKey.startsWith(`${ancestorKey}/`)
}

function doesLeaseScopeMatchRoute(comparableKey: string, route: HostRoute): boolean {
  const sepIndex = comparableKey.indexOf('::')
  const scope = sepIndex > 0 ? comparableKey.slice(0, sepIndex) : 'local'
  if (route.target.kind === 'environment') {
    const encodedEnvHost = toRuntimeExecutionHostId(route.target.environmentId)
    return (
      scope === route.target.environmentId ||
      scope === `runtime:${route.target.environmentId}` ||
      scope === encodedEnvHost ||
      (route.at !== undefined && scope === route.at)
    )
  }
  const expectedHost = route.at ?? 'local'
  return scope === expectedHost || (expectedHost === 'local' && scope === 'local')
}

function parseRemoteDirtyLeases(raw: unknown, currentWindowId: string): RawDirtyLeaseEntry[] {
  const list: readonly unknown[] | null = Array.isArray(raw)
    ? raw
    : typeof raw === 'object' && raw !== null && 'leases' in raw && Array.isArray(raw.leases)
      ? raw.leases
      : null
  if (!list) {
    return []
  }
  const entries: RawDirtyLeaseEntry[] = []
  for (const item of list) {
    if (
      typeof item === 'object' &&
      item !== null &&
      'comparableKey' in item &&
      typeof item.comparableKey === 'string' &&
      'ownerWindowId' in item &&
      isOrcaWindowId(item.ownerWindowId) &&
      item.ownerWindowId !== currentWindowId &&
      'filePath' in item &&
      typeof item.filePath === 'string'
    ) {
      entries.push({
        comparableKey: item.comparableKey,
        ownerWindowId: item.ownerWindowId,
        filePath: item.filePath,
        relativePath:
          'relativePath' in item && typeof item.relativePath === 'string'
            ? item.relativePath
            : item.filePath
      })
    }
  }
  return entries
}

export async function findCrossWindowDirtyWorkspaceEditConflict(
  context: LspModelContext,
  ordered: readonly LspDocumentChange[]
): Promise<string | null> {
  if (typeof window === 'undefined' || window.api?.windows?.canDetachWindows !== true) {
    return null
  }
  const liveWindowCount = Object.keys(useWindowTopologyStore.getState().windowsById).length
  if (liveWindowCount <= 1) {
    return null
  }
  const rawWindowId = window.api.windows.bootstrap?.windowId
  const currentWindowId = isOrcaWindowId(rawWindowId) ? rawWindowId : 'win_primary'

  let leases: RawDirtyLeaseEntry[]
  try {
    const raw = await callWindowRpc({ kind: 'main' }, DIRTY_LEASE_RPC_NAMESPACE, 'list')
    leases = parseRemoteDirtyLeases(raw, currentWindowId)
  } catch {
    return null
  }
  if (leases.length === 0) {
    return null
  }

  const isLocalCaseInsensitive =
    context.route.target.kind === 'local' &&
    (context.route.at ?? 'local') === 'local' &&
    (shortcutPlatform === 'darwin' || shortcutPlatform === 'win32')
  const toPathKey = (uriOrPath: string): string => {
    const normalized = stripTrailingSlash(normalizeLspUriForMatch(uriOrPath))
    return isLocalCaseInsensitive ? normalized.toLowerCase() : normalized
  }

  const exactKeys = new Set<string>()
  const prefixKeys: string[] = []
  for (const op of ordered) {
    if ('kind' in op) {
      if (op.kind === 'create') {
        exactKeys.add(toPathKey(op.uri))
      } else if (op.kind === 'rename') {
        prefixKeys.push(toPathKey(op.oldUri))
        exactKeys.add(toPathKey(op.newUri))
      } else {
        prefixKeys.push(toPathKey(op.uri))
      }
    } else if (op.edits.length > 0) {
      exactKeys.add(toPathKey(op.textDocument.uri))
    }
  }

  for (const lease of leases) {
    if (!doesLeaseScopeMatchRoute(lease.comparableKey, context.route)) {
      continue
    }
    const leaseKey = toPathKey(lease.filePath)
    if (
      exactKeys.has(leaseKey) ||
      prefixKeys.some((prefix) => isSameOrDescendantKey(leaseKey, prefix))
    ) {
      const label = lease.relativePath || lease.filePath
      return `Workspace edit aborted: "${label}" has unsaved changes in another Orca window. Save or discard those changes first.`
    }
  }
  return null
}
