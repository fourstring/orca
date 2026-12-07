import type {
  LspServerPushEvent,
  LspSessionStatusSnapshot
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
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

export class LspSessionStateStore {
  private readonly sessionsByHost = new Map<string, Map<string, LspSessionStatusSnapshot>>()
  private readonly listeners = new Set<() => void>()
  // Cleared on every mutation so useSyncExternalStore receives referentially stable snapshots.
  private readonly scopeSnapshotCache = new Map<string, readonly LspSessionStatusSnapshot[]>()

  upsertSessions(hostKey: string, sessions: readonly LspSessionStatusSnapshot[]): void {
    if (sessions.length === 0) {
      return
    }
    let hostMap = this.sessionsByHost.get(hostKey)
    if (!hostMap) {
      hostMap = new Map()
      this.sessionsByHost.set(hostKey, hostMap)
    }
    for (const session of sessions) {
      if (session.state === 'stopped') {
        hostMap.delete(session.sessionKey)
      } else {
        hostMap.set(session.sessionKey, session)
      }
    }
    this.notifyChanged()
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
    if (!this.sessionsByHost.delete(hostKey)) {
      return
    }
    this.notifyChanged()
  }

  clear(): void {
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
