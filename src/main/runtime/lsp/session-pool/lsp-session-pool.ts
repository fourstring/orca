import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type { LspSessionStatusSnapshot } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { normalizeHostFilesystemPath } from '../descriptor-registry/lsp-descriptor-registry'
import { createAbortError } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import type { LspManagedSession } from './lsp-managed-session'
import { buildAndStartPooledSession } from './lsp-session-pool-creation'
import {
  collectResolvedDescriptorSessions,
  deliverWatchedFileChangesToPool,
  evaluateWorkspaceTrustForDocument,
  isPromiseLike,
  listMatchingPoolSnapshots
} from './lsp-session-pool-queries'
import {
  awaitWithAbort,
  composeLspSessionKey,
  normalizeLspExecutionHostKey,
  type LspSessionPoolHooks,
  type LspSessionPoolSettings,
  type LspWatchedFileChange
} from './lsp-session-pool-types'
import { restartOrPromotePoolSessions } from './lsp-session-trust-reconciler'
import { resolveExistingPooledSession } from './lsp-session-trust-transition'

export type { LspSessionPoolHooks, LspSessionPoolSettings }

export class LspSessionPool {
  private readonly sessions = new Map<string, LspManagedSession>()
  private readonly inflightCreations = new Map<string, Promise<LspManagedSession>>()
  private readonly inflightTransitions = new Map<string, Promise<LspManagedSession | null>>()
  private disposed = false

  constructor(private readonly settings: LspSessionPoolSettings) {}

  values(): IterableIterator<LspManagedSession> {
    return this.sessions.values()
  }
  getSession(sessionKey: string): LspManagedSession | undefined {
    return this.sessions.get(sessionKey)
  }
  listMatchingSnapshots(filter: {
    executionHostId?: string | null
    workspaceRoot?: string | null
    filePath?: string
  }): LspSessionStatusSnapshot[] {
    return listMatchingPoolSnapshots(this.sessions.values(), filter)
  }

  restartMatching(
    filter: {
      executionHostId?: string | null
      workspaceRoot?: string | null
      sessionKey?: string
      serverId?: string
    },
    signal?: AbortSignal
  ): Promise<LspSessionStatusSnapshot[]> {
    return restartOrPromotePoolSessions({
      sessions: this.sessions,
      inflightCreations: this.inflightCreations,
      inflightTransitions: this.inflightTransitions,
      settings: this.settings,
      isDisposed: () => this.disposed,
      onlyTrustMismatched: false,
      filter,
      signal
    })
  }

  reconcileWorkspaceTrust(filter?: {
    executionHostId?: string | null
    workspaceRoot?: string | null
  }): Promise<LspSessionStatusSnapshot[]> {
    return this.disposed
      ? Promise.resolve([])
      : restartOrPromotePoolSessions({
          sessions: this.sessions,
          inflightCreations: this.inflightCreations,
          inflightTransitions: this.inflightTransitions,
          settings: this.settings,
          isDisposed: () => this.disposed,
          onlyTrustMismatched: true,
          filter: filter ?? {}
        })
  }

  deliverWatchedFileChanges(
    executionHostId: string,
    changes: readonly LspWatchedFileChange[]
  ): Promise<number> {
    return this.disposed
      ? Promise.resolve(0)
      : deliverWatchedFileChangesToPool(this.sessions.values(), executionHostId, changes)
  }

  async resolveSessions(
    params: {
      filePath: string
      languageId: string
      worktree?: string
      folderPath?: string
      executionHostId?: string
      workspaceBoundary?: string
    },
    options: {
      createIfMissing: boolean
      waitForExistingReady?: boolean
      serverId?: string
      signal?: AbortSignal
    }
  ): Promise<LspManagedSession[]> {
    if (options.signal?.aborted) {
      throw createAbortError(options.signal.reason)
    }
    if (this.disposed) {
      return this.failOrEmptyOnDisposed(options.createIfMissing)
    }
    const hostId = normalizeLspExecutionHostKey(params.executionHostId)
    const workspaceRoot = params.workspaceBoundary ?? params.worktree ?? params.folderPath ?? null
    const trustCheck = evaluateWorkspaceTrustForDocument({
      evaluator: this.settings.hooks.getWorkspaceTrustEvaluator(),
      executionHostId: hostId,
      workspaceRoot,
      filePath: params.filePath,
      signal: options.signal
    })
    const trustedWorkspace = isPromiseLike(trustCheck) ? await trustCheck : trustCheck
    if (this.disposed) {
      return this.failOrEmptyOnDisposed(options.createIfMissing)
    }

    const descriptors = this.settings.registry.resolveDescriptorsForDocument({
      languageId: params.languageId,
      filePath: params.filePath,
      serverId: options.serverId,
      workspaceRoot,
      trustedWorkspace
    })
    if (descriptors.length === 0) {
      return []
    }

    const attempts = await Promise.allSettled(
      descriptors.map((d) =>
        this.resolveSingleDescriptorSession(
          { filePath: params.filePath, workspaceRoot, hostId, trustedWorkspace },
          d,
          options
        )
      )
    )
    if (options.signal?.aborted) {
      throw createAbortError(options.signal.reason)
    }
    if (this.disposed) {
      return this.failOrEmptyOnDisposed(options.createIfMissing)
    }
    return collectResolvedDescriptorSessions(descriptors, attempts)
  }
  async dispose(): Promise<void> {
    this.disposed = true
    const active = [...this.sessions.values()]
    const inflight = [...this.inflightCreations.values()]
    const transitions = [...this.inflightTransitions.values()]
    this.sessions.clear()
    this.inflightCreations.clear()
    this.inflightTransitions.clear()
    const stopResolved = (p: Promise<LspManagedSession | null>): Promise<void> =>
      p.then(
        (s) => s?.stop(),
        () => undefined
      )
    await Promise.allSettled([
      ...active.map((session) => session.stop()),
      ...inflight.map(stopResolved),
      ...transitions.map(stopResolved)
    ])
  }

  private async resolveSingleDescriptorSession(
    scope: {
      filePath: string
      workspaceRoot: string | null
      hostId: string
      trustedWorkspace: boolean
    },
    descriptor: LspServerDescriptor,
    options: { createIfMissing: boolean; waitForExistingReady?: boolean; signal?: AbortSignal }
  ): Promise<LspManagedSession | null> {
    const { filePath, workspaceRoot, hostId, trustedWorkspace } = scope
    const projectRoot = await awaitWithAbort(
      this.settings.registry.resolveProjectRoot({
        filePath,
        workspaceRoot,
        descriptor,
        executionHostId: hostId,
        probeFs: this.settings.probeFs
      }),
      options.signal
    )
    this.assertNotDisposed()
    if (!projectRoot) {
      return null
    }
    const normalizedRoot = normalizeHostFilesystemPath(projectRoot)
    const sessionKey = composeLspSessionKey(hostId, normalizedRoot, descriptor.id)

    const activeTransition = this.inflightTransitions.get(sessionKey)
    if (activeTransition) {
      const transitioned = await awaitWithAbort(activeTransition, options.signal)
      this.assertNotDisposed()
      if (transitioned && transitioned.lifecycleState !== 'stopped') {
        return transitioned
      }
    }

    const existing = this.sessions.get(sessionKey)
    if (existing && existing.lifecycleState !== 'stopped') {
      return resolveExistingPooledSession({
        existing,
        filePath,
        sessions: this.sessions,
        inflightCreations: this.inflightCreations,
        inflightTransitions: this.inflightTransitions,
        settings: this.settings,
        assertNotDisposed: () => this.assertNotDisposed(),
        isDisposed: () => this.disposed,
        options
      })
    }
    if (!options.createIfMissing) {
      return null
    }
    try {
      const created = await awaitWithAbort(
        this.createPooledSession(sessionKey, hostId, normalizedRoot, descriptor, {
          filePath,
          workspaceRoot,
          documentTrusted: trustedWorkspace
        }),
        options.signal
      )
      if (options.waitForExistingReady !== false) {
        await created.ensureReady(options.signal)
        this.assertNotDisposed()
      }
      return created
    } catch (error) {
      const failed = this.sessions.get(sessionKey)
      if (options.waitForExistingReady === false && failed && !this.disposed) {
        return failed
      }
      throw error
    }
  }

  private createPooledSession(
    sessionKey: string,
    executionHostId: string,
    projectRoot: string,
    descriptor: LspServerDescriptor,
    context: { filePath?: string; workspaceRoot?: string | null; documentTrusted?: boolean }
  ): Promise<LspManagedSession> {
    const inflight = this.inflightCreations.get(sessionKey)
    if (inflight) {
      return inflight
    }
    const creation = buildAndStartPooledSession({
      sessionKey,
      executionHostId,
      projectRoot,
      descriptor,
      context,
      sessions: this.sessions,
      inflightCreations: this.inflightCreations,
      inflightTransitions: this.inflightTransitions,
      settings: this.settings,
      assertNotDisposed: () => this.assertNotDisposed(),
      isDisposed: () => this.disposed
    })
    this.inflightCreations.set(sessionKey, creation)
    const clear = (): void => {
      if (this.inflightCreations.get(sessionKey) === creation) {
        this.inflightCreations.delete(sessionKey)
      }
    }
    creation.then(clear, clear)
    return creation
  }

  private failOrEmptyOnDisposed(createIfMissing: boolean): LspManagedSession[] {
    if (createIfMissing) {
      throw new Error('LSP session pool is disposed')
    }
    return []
  }
  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('LSP session pool is disposed')
    }
  }
}
