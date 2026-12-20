import {
  LOCAL_EXECUTION_HOST_ID,
  parseExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import type { LspExternalDefinitionAllowance } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { hostRouteKey } from '../../../../runtime/lsp/lsp-runtime-client'
import {
  captureHostIdentityFence,
  isHostIdentityContinued,
  type HostIdentityFence
} from '../../../../runtime/rpc/environment-revisions/host-identity-fence'
import {
  getRuntimeEnvironmentRevision,
  onRuntimeEnvironmentRevisionsChanged,
  onRuntimeEnvironmentsRetired
} from '../../../../runtime/rpc/environment-revisions/runtime-environment-revision'
import type { HostRoute } from '../../../../runtime/rpc/targets/runtime-client-target'
import { normalizeLspUriForMatch } from './lsp-monaco-protocol-codec'

type CachedExternalDefinitionAllowance = {
  allowance: LspExternalDefinitionAllowance
  route: HostRoute
  fence: HostIdentityFence
}

function routeFromExecutionHostId(executionHostId: string): HostRoute {
  const parsed = parseExecutionHostId(executionHostId)
  if (parsed?.kind === 'runtime') {
    return {
      target: { kind: 'environment', environmentId: parsed.environmentId },
      at: LOCAL_EXECUTION_HOST_ID
    }
  }
  return {
    target: { kind: 'local' },
    at: parsed ? parsed.id : LOCAL_EXECUTION_HOST_ID
  }
}

function currentAllowancePairingRevision(route: HostRoute): number | undefined {
  return route.target.kind === 'environment'
    ? getRuntimeEnvironmentRevision(route.target.environmentId)
    : undefined
}

function isAllowanceFenceValid(fence: HostIdentityFence): boolean {
  if (!isHostIdentityContinued(fence)) {
    return false
  }
  if (
    fence.route.target.kind === 'environment' &&
    getRuntimeEnvironmentRevision(fence.route.target.environmentId) !== fence.pairingRevision
  ) {
    return false
  }
  return (
    captureHostIdentityFence(fence.route).sshTargetConnectionGeneration ===
    fence.sshTargetConnectionGeneration
  )
}

function allowanceKey(
  route: HostRoute,
  pairingRevision: number | undefined,
  filePath: string
): string {
  return `${hostRouteKey(route)}\0${pairingRevision ?? ''}\0${normalizeLspUriForMatch(filePath)}`
}

export class LspExternalDefinitionAllowanceCache {
  private readonly entries = new Map<string, CachedExternalDefinitionAllowance>()

  constructor(private readonly now: () => number = () => Date.now()) {}

  recordAllowances(
    allowances: readonly LspExternalDefinitionAllowance[] | undefined,
    route?: HostRoute,
    capturedFence?: HostIdentityFence
  ): void {
    if (!allowances || allowances.length === 0) {
      return
    }
    if (capturedFence && !isAllowanceFenceValid(capturedFence)) {
      return
    }
    const currentTime = this.now()
    for (const allowance of allowances) {
      if (allowance.expiresAt <= currentTime) {
        continue
      }
      const effectiveRoute = route ?? routeFromExecutionHostId(allowance.executionHostId)
      const fence = capturedFence ?? captureHostIdentityFence(effectiveRoute)
      if (!isAllowanceFenceValid(fence)) {
        continue
      }
      this.entries.set(allowanceKey(effectiveRoute, fence.pairingRevision, allowance.filePath), {
        allowance,
        route: effectiveRoute,
        fence
      })
    }
  }

  getAllowanceForRoute(route: HostRoute, filePath: string): LspExternalDefinitionAllowance | null {
    const key = allowanceKey(route, currentAllowancePairingRevision(route), filePath)
    const entry = this.entries.get(key)
    if (!entry) {
      return null
    }
    if (entry.allowance.expiresAt <= this.now() || !isAllowanceFenceValid(entry.fence)) {
      this.entries.delete(key)
      return null
    }
    return entry.allowance
  }

  getAllowance(executionHostId: string, filePath: string): LspExternalDefinitionAllowance | null {
    return this.getAllowanceForRoute(routeFromExecutionHostId(executionHostId), filePath)
  }

  getAllAllowances(): LspExternalDefinitionAllowance[] {
    this.pruneExpired()
    return [...this.entries.values()].map((entry) => entry.allowance)
  }

  invalidateEnvironments(environmentIds: readonly string[]): void {
    if (environmentIds.length === 0) {
      return
    }
    const affected = new Set(environmentIds)
    for (const [key, entry] of this.entries) {
      if (
        entry.route.target.kind === 'environment' &&
        affected.has(entry.route.target.environmentId)
      ) {
        this.entries.delete(key)
      }
    }
  }

  invalidateRoute(route: HostRoute): void {
    const targetKey = hostRouteKey(route)
    for (const [key, entry] of this.entries) {
      if (hostRouteKey(entry.route) === targetKey) {
        this.entries.delete(key)
      }
    }
  }

  pruneExpired(): void {
    const currentTime = this.now()
    for (const [key, entry] of this.entries) {
      if (entry.allowance.expiresAt <= currentTime || !isAllowanceFenceValid(entry.fence)) {
        this.entries.delete(key)
      }
    }
  }

  clear(): void {
    this.entries.clear()
  }
}

let sharedAllowanceCache: LspExternalDefinitionAllowanceCache | null = null
let sharedAllowanceInvalidationCleanup: (() => void) | null = null

export function getLspExternalDefinitionAllowanceCache(): LspExternalDefinitionAllowanceCache {
  if (!sharedAllowanceCache) {
    const cache = new LspExternalDefinitionAllowanceCache()
    const stopRetired = onRuntimeEnvironmentsRetired((ids) => cache.invalidateEnvironments(ids))
    const stopRevised = onRuntimeEnvironmentRevisionsChanged((ids) =>
      cache.invalidateEnvironments(ids)
    )
    sharedAllowanceCache = cache
    sharedAllowanceInvalidationCleanup = () => {
      stopRetired()
      stopRevised()
    }
  }
  return sharedAllowanceCache
}

export function resetLspExternalDefinitionAllowanceCacheForTesting(): void {
  sharedAllowanceInvalidationCleanup?.()
  sharedAllowanceInvalidationCleanup = null
  sharedAllowanceCache?.clear()
  sharedAllowanceCache = null
}
