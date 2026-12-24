import type {
  LspServerPushEvent,
  LspSessionStatusSnapshot
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import { hostRouteKey } from './lsp-open-document-registry'
import {
  buildLspScopeCacheKey,
  isLspPathInsideOrEqual,
  matchesLspSessionScope,
  sessionMatchesLspDocument,
  sessionMatchesLspFileExtension,
  sessionMatchesLspLanguageId,
  type LspSessionScopeFilter
} from './lsp-session-scope-matcher'

export {
  isLspPathInsideOrEqual,
  sessionMatchesLspDocument,
  sessionMatchesLspFileExtension,
  sessionMatchesLspLanguageId,
  type LspSessionScopeFilter
}

export type LspDiagnosticsPushEvent = Extract<LspServerPushEvent, { type: 'diagnostics' }>
export type LspSessionStatusPushEvent = Extract<LspServerPushEvent, { type: 'sessionStatus' }>
export type LspProgressPushEvent = Extract<LspServerPushEvent, { type: 'progress' }>
export type LspCapabilitiesChangedPushEvent = Extract<
  LspServerPushEvent,
  { type: 'capabilitiesChanged' }
>
export type LspRefreshPushEvent = Extract<LspServerPushEvent, { type: 'refresh' }>
export type LspLogMessagePushEvent = Extract<LspServerPushEvent, { type: 'logMessage' }>

function areSessionSnapshotsEquivalent(
  left: LspSessionStatusSnapshot | undefined,
  right: LspSessionStatusSnapshot
): boolean {
  return left !== undefined && JSON.stringify(left) === JSON.stringify(right)
}

export class LspSessionStateStore {
  private readonly sessionsByHost = new Map<string, Map<string, LspSessionStatusSnapshot>>()
  private readonly staleKeysByHost = new Map<string, Set<string>>()
  private readonly flushStaleOnNextPushHosts = new Set<string>()
  private readonly listeners = new Set<() => void>()
  // Cleared on every mutation so useSyncExternalStore receives referentially stable snapshots.
  private readonly scopeSnapshotCache = new Map<string, readonly LspSessionStatusSnapshot[]>()

  getSession(hostKey: string, sessionKey: string): LspSessionStatusSnapshot | undefined {
    return this.sessionsByHost.get(hostKey)?.get(sessionKey)
  }

  upsertSessions(hostKey: string, sessions: readonly LspSessionStatusSnapshot[]): void {
    if (sessions.length === 0) {
      return
    }
    let hostMap = this.sessionsByHost.get(hostKey)
    if (!hostMap) {
      hostMap = new Map()
      this.sessionsByHost.set(hostKey, hostMap)
    }
    const staleKeys = this.staleKeysByHost.get(hostKey)
    let changed = false
    for (const session of sessions) {
      staleKeys?.delete(session.sessionKey)
      if (session.state === 'stopped') {
        if (hostMap.delete(session.sessionKey)) {
          changed = true
        }
      } else {
        const prev = hostMap.get(session.sessionKey)
        if (!areSessionSnapshotsEquivalent(prev, session)) {
          changed = true
        }
        hostMap.set(session.sessionKey, session)
      }
    }
    if (staleKeys && staleKeys.size === 0) {
      this.staleKeysByHost.delete(hostKey)
      this.flushStaleOnNextPushHosts.delete(hostKey)
    } else if (this.flushStaleOnNextPushHosts.delete(hostKey) && staleKeys) {
      for (const staleKey of staleKeys) {
        if (hostMap.delete(staleKey)) {
          changed = true
        }
      }
      this.staleKeysByHost.delete(hostKey)
    }
    if (hostMap.size === 0) {
      this.sessionsByHost.delete(hostKey)
    }
    if (changed) {
      this.notifyChanged()
    }
  }

  /** Retains existing session snapshots during transient reconnect so providers stay mounted without thrashing. */
  markHostStaleForReconnect(hostKey: string): void {
    const hostMap = this.sessionsByHost.get(hostKey)
    if (!hostMap || hostMap.size === 0) {
      this.staleKeysByHost.delete(hostKey)
      this.flushStaleOnNextPushHosts.delete(hostKey)
      return
    }
    this.staleKeysByHost.set(hostKey, new Set(hostMap.keys()))
    this.flushStaleOnNextPushHosts.delete(hostKey)
  }

  /** Marks unrefreshed pre-disconnect keys for eviction on the next reconnect push event when `statusList` is unavailable. */
  armFallbackStaleEvictionOnNextPush(hostKey: string): void {
    if (this.staleKeysByHost.has(hostKey)) {
      this.flushStaleOnNextPushHosts.add(hostKey)
    }
  }

  /** Atomically reconciles a host's live sessions from an authoritative `statusList` snapshot. */
  replaceHostSessions(hostKey: string, sessions: readonly LspSessionStatusSnapshot[]): void {
    this.staleKeysByHost.delete(hostKey)
    this.flushStaleOnNextPushHosts.delete(hostKey)
    const nextMap = new Map<string, LspSessionStatusSnapshot>()
    for (const session of sessions) {
      if (session.state !== 'stopped') {
        nextMap.set(session.sessionKey, session)
      }
    }
    const prevMap = this.sessionsByHost.get(hostKey)
    if (nextMap.size === 0) {
      if (prevMap && prevMap.size > 0) {
        this.sessionsByHost.delete(hostKey)
        this.notifyChanged()
      } else {
        this.sessionsByHost.delete(hostKey)
      }
      return
    }
    let changed = !prevMap || prevMap.size !== nextMap.size
    if (!changed && prevMap) {
      for (const [key, nextSession] of nextMap) {
        if (!areSessionSnapshotsEquivalent(prevMap.get(key), nextSession)) {
          changed = true
          break
        }
      }
    }
    this.sessionsByHost.set(hostKey, nextMap)
    if (changed) {
      this.notifyChanged()
    }
  }

  applyPushEvent(hostKey: string, event: LspServerPushEvent): void {
    if (event.type === 'sessionStatus') {
      this.upsertSessions(hostKey, [event.session])
      return
    }
    const hostMap = this.sessionsByHost.get(hostKey)
    const existing = hostMap?.get(event.sessionKey)
    if (!existing || !hostMap) {
      return
    }
    if (event.type === 'progress') {
      hostMap.set(event.sessionKey, {
        ...existing,
        progress: event.progress.kind === 'end' ? null : event.progress
      })
      this.notifyChanged()
      return
    }
    if (event.type === 'capabilitiesChanged') {
      hostMap.set(event.sessionKey, {
        ...existing,
        dynamicCapabilities: event.dynamicCapabilities
      })
      this.notifyChanged()
    }
  }

  clearHost(hostKey: string): void {
    this.staleKeysByHost.delete(hostKey)
    this.flushStaleOnNextPushHosts.delete(hostKey)
    if (!this.sessionsByHost.delete(hostKey)) {
      return
    }
    this.notifyChanged()
  }

  clear(): void {
    this.staleKeysByHost.clear()
    this.flushStaleOnNextPushHosts.clear()
    if (this.sessionsByHost.size === 0) {
      return
    }
    this.sessionsByHost.clear()
    this.notifyChanged()
  }

  subscribeSessions(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  notifyExternalScopeChanged(): void {
    for (const listener of Array.from(this.listeners)) {
      listener()
    }
  }

  getSessionsForScope(scope?: LspSessionScopeFilter): readonly LspSessionStatusSnapshot[] {
    const cacheKey = buildLspScopeCacheKey(scope)
    const cached = this.scopeSnapshotCache.get(cacheKey)
    if (cached) {
      return cached
    }
    const matched: LspSessionStatusSnapshot[] = []
    if (scope?.route) {
      const targetHostKey = hostRouteKey(scope.route)
      const hostMap = this.sessionsByHost.get(targetHostKey)
      if (hostMap) {
        for (const session of hostMap.values()) {
          if (matchesLspSessionScope(targetHostKey, session, scope)) {
            matched.push(session)
          }
        }
      }
    } else {
      for (const [entryHostKey, hostMap] of this.sessionsByHost.entries()) {
        for (const session of hostMap.values()) {
          if (matchesLspSessionScope(entryHostKey, session, scope)) {
            matched.push(session)
          }
        }
      }
    }
    matched.sort((left, right) => left.sessionKey.localeCompare(right.sessionKey))
    const frozen = Object.freeze(matched)
    this.scopeSnapshotCache.set(cacheKey, frozen)
    return frozen
  }

  private notifyChanged(): void {
    this.scopeSnapshotCache.clear()
    for (const listener of Array.from(this.listeners)) {
      listener()
    }
  }
}

export async function callAndUpsertHostSessions<TResult>(params: {
  route: HostRoute
  sessionStore: LspSessionStateStore
  invoke: () => Promise<TResult>
  extractSessions: (result: TResult) => readonly LspSessionStatusSnapshot[]
}): Promise<TResult> {
  const result = await params.invoke()
  params.sessionStore.upsertSessions(hostRouteKey(params.route), params.extractSessions(result))
  return result
}

export function disposeRuntimeClientResources(params: {
  recoveryCoordinator: { dispose(): void }
  syncTracker: { dispose(): void }
  streamManager: { dispose(): void } | null
  sendQueue: { clear(): void }
  eventListeners: { clear(): void }
  reconnectedListeners: { clear(): void }
  observedSessionReceiptHosts: { clear(): void }
  observedLegacyBatchHosts: { clear(): void }
  openDocuments: { clear(): void }
  sessionStore: { clear(): void }
}): void {
  params.recoveryCoordinator.dispose()
  params.syncTracker.dispose()
  params.streamManager?.dispose()
  params.sendQueue.clear()
  params.eventListeners.clear()
  params.reconnectedListeners.clear()
  params.observedSessionReceiptHosts.clear()
  params.observedLegacyBatchHosts.clear()
  params.openDocuments.clear()
  params.sessionStore.clear()
}
