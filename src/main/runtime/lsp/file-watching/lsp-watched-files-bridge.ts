import type {
  LspServerPushEvent,
  LspSessionStatusSnapshot
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { isPathInsideWorkspaceRoot } from '../descriptor-registry/lsp-project-root-resolver'
import {
  normalizeLspExecutionHostKey,
  type LspWatchedFilesRegistrationEvent
} from '../session-pool/lsp-session-pool-types'
import type { LspSessionSupervisor } from '../session-pool/lsp-session-supervisor'
import {
  createRuntimeLspHostWatcherSource,
  type LspHostWatcherSource,
  type LspRawHostWatchEvent
} from './lsp-host-watcher-source'
import {
  LspWatchedFileCoalescer,
  type CoalescedWatchedFileChange
} from './lsp-watched-file-coalescer'
import {
  buildStaticWatchedFileSpecs,
  collectWatchRootsForSpecs,
  extractWatchedFileSpecsFromDynamicCapabilities,
  isIgnoredLspWatchedPath,
  LSP_FILE_CHANGE_TYPE,
  matchesAnyWatchedFileSpec,
  type LspWatchedFileSpec
} from './lsp-watched-file-matcher'
import { LspWatchedRootLeasePool } from './lsp-watched-root-lease-pool'

export type LspWatchedFilesBridgeOptions = {
  readonly watcherSource?: LspHostWatcherSource
  readonly executionHostId?: string
  readonly coalesceWindowMs?: number
  readonly onDeliveryError?: (error: unknown) => void
}

type TrackedWatchedSession = {
  readonly sessionKey: string
  readonly serverId: string
  readonly executionHostId: string
  readonly projectRoot: string
  readonly watchers: readonly LspWatchedFileSpec[]
  readonly watchRoots: readonly string[]
  readonly hasAbsolutePattern: boolean
}

const WINDOWS_DRIVE_POSIX_PATTERN = /^[A-Za-z]:\//

function hasAbsoluteGlobSpec(specs: readonly LspWatchedFileSpec[]): boolean {
  return specs.some((spec) => {
    if (spec.basePath) {
      return false
    }
    const normalized = spec.pattern.replace(/\\/g, '/')
    return normalized.startsWith('/') || WINDOWS_DRIVE_POSIX_PATTERN.test(normalized)
  })
}

function mapRawHostWatchEvents(
  events: readonly LspRawHostWatchEvent[]
): CoalescedWatchedFileChange[] {
  const mapped: CoalescedWatchedFileChange[] = []
  for (const event of events) {
    if (event.kind === 'overflow') {
      continue
    }
    if (event.kind === 'create') {
      mapped.push({ filePath: event.absolutePath, type: LSP_FILE_CHANGE_TYPE.Created })
    } else if (event.kind === 'update') {
      mapped.push({ filePath: event.absolutePath, type: LSP_FILE_CHANGE_TYPE.Changed })
    } else if (event.kind === 'delete') {
      mapped.push({ filePath: event.absolutePath, type: LSP_FILE_CHANGE_TYPE.Deleted })
    } else if (event.kind === 'rename') {
      if (event.oldAbsolutePath && event.oldAbsolutePath !== event.absolutePath) {
        mapped.push({ filePath: event.oldAbsolutePath, type: LSP_FILE_CHANGE_TYPE.Deleted })
        mapped.push({ filePath: event.absolutePath, type: LSP_FILE_CHANGE_TYPE.Created })
      } else {
        mapped.push({ filePath: event.absolutePath, type: LSP_FILE_CHANGE_TYPE.Changed })
      }
    }
  }
  return mapped
}

export class LspWatchedFilesBridge {
  private readonly executionHostId: string
  private readonly coalescer: LspWatchedFileCoalescer
  private readonly leasePool: LspWatchedRootLeasePool
  private readonly onDeliveryError?: (error: unknown) => void
  private readonly sessions = new Map<string, TrackedWatchedSession>()
  private readonly unsubscribers: (() => void)[] = []
  private disposed = false
  private disposePromise: Promise<void> | null = null

  constructor(
    private readonly supervisor: LspSessionSupervisor,
    options: LspWatchedFilesBridgeOptions = {}
  ) {
    this.executionHostId = normalizeLspExecutionHostKey(options.executionHostId)
    const watcherSource = options.watcherSource ?? createRuntimeLspHostWatcherSource()
    this.onDeliveryError = options.onDeliveryError
    this.coalescer = new LspWatchedFileCoalescer({
      windowMs: options.coalesceWindowMs,
      onFlush: (changes) => this.handleFlushedChanges(changes)
    })
    this.leasePool = new LspWatchedRootLeasePool(watcherSource, (events) =>
      this.ingestHostWatchEvents(events)
    )

    this.unsubscribers.push(
      supervisor.subscribeEvents((event) => this.handleSupervisorEvent(event), {
        executionHostId: this.executionHostId
      }),
      supervisor.onWatchedFilesRegistrationChanged((event) =>
        this.handleWatchedFilesRegistration(event)
      ),
      supervisor.onDispose(() => this.dispose())
    )

    if (watcherSource.observePassiveEvents) {
      this.unsubscribers.push(
        watcherSource.observePassiveEvents((_rootPath, events) =>
          this.ingestHostWatchEvents(events)
        )
      )
    }

    void this.supervisor
      .statusList({ executionHostId: this.executionHostId })
      .then(({ sessions }) => {
        if (this.disposed) {
          return
        }
        for (const session of sessions) {
          this.syncSessionSnapshot(session)
        }
      })
      .catch(() => undefined)
  }

  get activeWatchedRoots(): string[] {
    return this.leasePool.activeRoots
  }

  get activeSessionCount(): number {
    return this.sessions.size
  }

  ingestHostWatchEvents(events: readonly LspRawHostWatchEvent[]): void {
    if (this.disposed || events.length === 0 || this.sessions.size === 0) {
      return
    }
    const candidateChanges = mapRawHostWatchEvents(events).filter(
      (change) =>
        !isIgnoredLspWatchedPath(change.filePath) && this.isPathPotentiallyWatched(change.filePath)
    )
    if (candidateChanges.length > 0) {
      this.coalescer.enqueue(candidateChanges)
    }
  }

  reconcileWatchLeases(): void {
    this.reconcileRootLeases()
  }

  dispose(): Promise<void> {
    if (this.disposePromise) {
      return this.disposePromise
    }
    this.disposed = true
    this.coalescer.dispose()
    for (const unsubscribe of this.unsubscribers.splice(0)) {
      unsubscribe()
    }
    this.sessions.clear()
    this.disposePromise = this.leasePool.dispose()
    return this.disposePromise
  }

  private handleSupervisorEvent(event: LspServerPushEvent): void {
    if (this.disposed || event.type !== 'sessionStatus') {
      return
    }
    this.syncSessionSnapshot(event.session)
  }

  private syncSessionSnapshot(session: LspSessionStatusSnapshot): void {
    if (session.executionHostId !== this.executionHostId) {
      return
    }
    if (session.state === 'stopped' || session.state === 'error') {
      if (this.sessions.delete(session.sessionKey)) {
        this.reconcileRootLeases()
      }
      return
    }
    if (session.state !== 'ready' && session.state !== 'indexing') {
      return
    }
    const staticGlobs = this.supervisor.registry.getDescriptor(
      session.serverId,
      session.projectRoot
    )?.watchedFileGlobs
    const watchers = extractWatchedFileSpecsFromDynamicCapabilities(
      session.dynamicCapabilities,
      staticGlobs
    )
    this.updateTrackedSession({
      sessionKey: session.sessionKey,
      serverId: session.serverId,
      executionHostId: session.executionHostId,
      projectRoot: session.projectRoot,
      watchers
    })
  }

  private handleWatchedFilesRegistration(event: LspWatchedFilesRegistrationEvent): void {
    if (this.disposed || event.executionHostId !== this.executionHostId) {
      return
    }
    const watchers = event.watchers ?? buildStaticWatchedFileSpecs(event.globs)
    this.updateTrackedSession({
      sessionKey: event.sessionKey,
      serverId: event.serverId,
      executionHostId: event.executionHostId,
      projectRoot: event.projectRoot,
      watchers
    })
  }

  private updateTrackedSession(params: {
    sessionKey: string
    serverId: string
    executionHostId: string
    projectRoot: string
    watchers: readonly LspWatchedFileSpec[]
  }): void {
    const watchRoots = collectWatchRootsForSpecs(params.projectRoot, params.watchers)
    this.sessions.set(params.sessionKey, {
      ...params,
      watchRoots,
      hasAbsolutePattern: hasAbsoluteGlobSpec(params.watchers)
    })
    this.reconcileRootLeases()
  }

  private isPathPotentiallyWatched(filePath: string): boolean {
    for (const session of this.sessions.values()) {
      if (session.watchers.length === 0) {
        continue
      }
      if (
        session.hasAbsolutePattern ||
        session.watchRoots.some((root) => isPathInsideWorkspaceRoot(filePath, root))
      ) {
        return true
      }
    }
    return false
  }

  private handleFlushedChanges(changes: readonly CoalescedWatchedFileChange[]): void {
    if (this.disposed || changes.length === 0 || this.sessions.size === 0) {
      return
    }
    const matched = changes.filter((change) => {
      for (const session of this.sessions.values()) {
        if (matchesAnyWatchedFileSpec(change, session.projectRoot, session.watchers)) {
          return true
        }
      }
      return false
    })
    if (matched.length === 0) {
      return
    }
    void this.supervisor
      .deliverWatchedFileChanges({ executionHostId: this.executionHostId, changes: matched })
      .catch((error: unknown) => {
        this.onDeliveryError?.(error)
      })
  }

  private reconcileRootLeases(): void {
    if (this.disposed) {
      return
    }
    const requiredRoots: string[] = []
    for (const session of this.sessions.values()) {
      for (const root of session.watchRoots) {
        requiredRoots.push(root)
      }
    }
    this.leasePool.reconcile(requiredRoots)
  }
}
