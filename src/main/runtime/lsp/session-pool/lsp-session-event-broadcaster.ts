import type { LspServerPushEvent } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { normalizeHostFilesystemPath } from '../descriptor-registry/lsp-descriptor-registry'
import type { LspManagedSession } from './lsp-managed-session'
import {
  matchesSessionScopeFilter,
  normalizeLspExecutionHostKey,
  type LspEventSubscriber,
  type LspWatchedFilesRegistrationEvent
} from './lsp-session-pool-types'

type LspDiagnosticsPushEvent = Extract<LspServerPushEvent, { type: 'diagnostics' }>

const MAX_RETAINED_DIAGNOSTICS_PER_SESSION = 128

export class LspSessionEventBroadcaster {
  private readonly subscribers = new Set<LspEventSubscriber>()
  private readonly watchedFilesListeners = new Set<
    (event: LspWatchedFilesRegistrationEvent) => void
  >()
  private readonly disposeListeners = new Set<() => Promise<void> | void>()
  private readonly retainedDiagnosticsBySession = new Map<
    string,
    Map<string, LspDiagnosticsPushEvent>
  >()

  subscribeEvents(
    listener: (event: LspServerPushEvent) => void,
    filter?: { executionHostId?: string; workspaceRoot?: string }
  ): () => void {
    const entry: LspEventSubscriber = {
      listener,
      ...(filter?.executionHostId
        ? { executionHostId: normalizeLspExecutionHostKey(filter.executionHostId) }
        : {}),
      ...(filter?.workspaceRoot
        ? { workspaceRoot: normalizeHostFilesystemPath(filter.workspaceRoot) }
        : {})
    }
    this.subscribers.add(entry)
    return () => {
      this.subscribers.delete(entry)
    }
  }

  onWatchedFilesRegistrationChanged(
    listener: (event: LspWatchedFilesRegistrationEvent) => void
  ): () => void {
    this.watchedFilesListeners.add(listener)
    return () => {
      this.watchedFilesListeners.delete(listener)
    }
  }

  onDispose(listener: () => Promise<void> | void): () => void {
    this.disposeListeners.add(listener)
    return () => {
      this.disposeListeners.delete(listener)
    }
  }

  async runDisposeHooks(): Promise<void> {
    const hooks = [...this.disposeListeners]
    this.disposeListeners.clear()
    await Promise.allSettled(
      hooks.map(async (hook) => {
        await hook()
      })
    )
  }

  broadcastEvent(
    sourceSession: LspManagedSession,
    event: LspServerPushEvent,
    options?: { skipRetention?: boolean }
  ): void {
    if (!options?.skipRetention && event.type === 'diagnostics' && !event.isShadowDocument) {
      this.retainDiagnosticEvent(sourceSession, event)
    }
    for (const sub of this.subscribers) {
      if (matchesSessionScopeFilter(sourceSession, sub)) {
        try {
          sub.listener(event)
        } catch {
          /* isolate faulty event subscriber */
        }
      }
    }
  }

  clearSessionDiagnostics(sessionKey: string): void {
    this.retainedDiagnosticsBySession.delete(sessionKey)
  }

  collectReconnectSnapshotEvents(
    sessions: Iterable<LspManagedSession>,
    filter?: { executionHostId?: string | null; workspaceRoot?: string | null },
    hasPendingBackpressure?: (sessionKey: string, documentUri: string) => boolean
  ): LspServerPushEvent[] {
    const normalizedFilter = {
      executionHostId: filter?.executionHostId
        ? normalizeLspExecutionHostKey(filter.executionHostId)
        : null,
      workspaceRoot: filter?.workspaceRoot
        ? normalizeHostFilesystemPath(filter.workspaceRoot)
        : null
    }
    const statusEvents: LspServerPushEvent[] = []
    const diagnosticEvents: LspServerPushEvent[] = []
    for (const session of sessions) {
      if (
        session.lifecycleState === 'stopped' ||
        !matchesSessionScopeFilter(session, normalizedFilter)
      ) {
        continue
      }
      statusEvents.push({ type: 'sessionStatus', session: session.snapshot() })
      const retained = this.retainedDiagnosticsBySession.get(session.sessionKey)
      if (!retained) {
        continue
      }
      for (const diag of retained.values()) {
        if (
          session.hasOpenDocument(diag.documentUri, false) &&
          !hasPendingBackpressure?.(session.sessionKey, diag.documentUri)
        ) {
          diagnosticEvents.push(diag)
        }
      }
    }
    return [...statusEvents, ...diagnosticEvents]
  }

  broadcastWatchedFiles(event: LspWatchedFilesRegistrationEvent): void {
    for (const listener of this.watchedFilesListeners) {
      try {
        listener(event)
      } catch {
        /* isolate faulty watched-files listener */
      }
    }
  }

  clear(): void {
    this.subscribers.clear()
    this.watchedFilesListeners.clear()
    this.disposeListeners.clear()
    this.retainedDiagnosticsBySession.clear()
  }

  private retainDiagnosticEvent(session: LspManagedSession, event: LspDiagnosticsPushEvent): void {
    let map = this.retainedDiagnosticsBySession.get(session.sessionKey)
    if (event.diagnostics.length === 0 && !session.hasOpenDocument(event.documentUri, false)) {
      map?.delete(event.documentUri)
      return
    }
    if (!map) {
      map = new Map()
      this.retainedDiagnosticsBySession.set(session.sessionKey, map)
    }
    map.delete(event.documentUri)
    if (map.size >= MAX_RETAINED_DIAGNOSTICS_PER_SESSION) {
      const victim = this.findEvictableDiagnosticUri(session, map)
      if (victim !== undefined) {
        map.delete(victim)
      }
    }
    map.set(event.documentUri, event)
  }

  private findEvictableDiagnosticUri(
    session: LspManagedSession,
    map: ReadonlyMap<string, LspDiagnosticsPushEvent>
  ): string | undefined {
    for (const uri of map.keys()) {
      if (!session.hasOpenDocument(uri, false)) {
        return uri
      }
    }
    return map.keys().next().value
  }
}
