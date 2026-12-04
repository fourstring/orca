import type { LspServerPushEvent } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { normalizeHostFilesystemPath } from '../descriptor-registry/lsp-descriptor-registry'
import type { LspManagedSession } from './lsp-managed-session'
import {
  matchesSessionScopeFilter,
  normalizeLspExecutionHostKey,
  type LspEventSubscriber,
  type LspWatchedFilesRegistrationEvent
} from './lsp-session-pool-types'

export class LspSessionEventBroadcaster {
  private readonly subscribers = new Set<LspEventSubscriber>()
  private readonly watchedFilesListeners = new Set<
    (event: LspWatchedFilesRegistrationEvent) => void
  >()
  private readonly disposeListeners = new Set<() => Promise<void> | void>()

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

  broadcastEvent(sourceSession: LspManagedSession, event: LspServerPushEvent): void {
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
  }
}
