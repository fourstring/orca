import { comparablePathKey } from '../descriptor-registry/lsp-project-root-resolver'
import type {
  LspHostWatcherSource,
  LspRawHostWatchEvent,
  LspWatchedRootRelease
} from './lsp-host-watcher-source'
import { collapseCoveredWatchRoots } from './lsp-watched-file-matcher'

type RootWatchLease = {
  readonly rootPath: string
  readonly abortController: AbortController
  release: LspWatchedRootRelease | null
  setupPromise: Promise<void>
  closed: boolean
  releasePromise: Promise<void> | null
}

export class LspWatchedRootLeasePool {
  private readonly leases = new Map<string, RootWatchLease>()
  private disposed = false

  constructor(
    private readonly watcherSource: LspHostWatcherSource,
    private readonly onEvents: (events: readonly LspRawHostWatchEvent[]) => void
  ) {}

  get activeRoots(): string[] {
    return [...this.leases.values()].map((lease) => lease.rootPath)
  }

  reconcile(requiredRoots: readonly string[]): void {
    if (this.disposed) {
      return
    }
    const minimalRoots = collapseCoveredWatchRoots(requiredRoots).filter(
      (root) => !this.watcherSource.isCoveredByExistingWatcher?.(root)
    )
    const desiredByKey = new Map(minimalRoots.map((root) => [comparablePathKey(root), root]))

    for (const [key, lease] of this.leases) {
      if (!desiredByKey.has(key)) {
        this.leases.delete(key)
        void this.releaseLease(lease)
      }
    }
    for (const [key, rootPath] of desiredByKey) {
      if (!this.leases.has(key)) {
        this.acquireLease(key, rootPath)
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const active = [...this.leases.values()]
    this.leases.clear()
    await Promise.allSettled(active.map((lease) => this.releaseLease(lease)))
  }

  private acquireLease(key: string, rootPath: string): void {
    const abortController = new AbortController()
    const lease: RootWatchLease = {
      rootPath,
      abortController,
      release: null,
      setupPromise: Promise.resolve(),
      closed: false,
      releasePromise: null
    }
    this.leases.set(key, lease)
    lease.setupPromise = Promise.resolve()
      .then(() =>
        this.watcherSource.watchRoot(
          rootPath,
          {
            onEvents: (events) => {
              if (!lease.closed && !this.disposed) {
                this.onEvents(events)
              }
            },
            onTerminalError: () => {
              if (this.leases.get(key) === lease) {
                this.leases.delete(key)
              }
              lease.closed = true
            }
          },
          abortController.signal
        )
      )
      .then(
        async (release) => {
          if (lease.closed || this.disposed) {
            await Promise.resolve(release()).catch(() => undefined)
            return
          }
          lease.release = release
        },
        () => {
          if (this.leases.get(key) === lease) {
            this.leases.delete(key)
          }
        }
      )
  }

  private releaseLease(lease: RootWatchLease): Promise<void> {
    if (lease.releasePromise) {
      return lease.releasePromise
    }
    lease.closed = true
    lease.abortController.abort()
    const attempt = lease.setupPromise
      .catch(() => undefined)
      .then(async () => {
        const release = lease.release
        lease.release = null
        if (release) {
          await Promise.resolve(release()).catch(() => undefined)
        }
      })
    lease.releasePromise = attempt
    return attempt
  }
}
