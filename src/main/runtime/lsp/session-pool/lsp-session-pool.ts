import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type { LspSessionStatusSnapshot } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { normalizeHostFilesystemPath } from '../descriptor-registry/lsp-descriptor-registry'
import { createAbortError } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import type { LspManagedSession } from './lsp-managed-session'
import {
  collectResolvedDescriptorSessions,
  createPoolManagedSession,
  deliverWatchedFileChangesToPool,
  evaluateWorkspaceTrustForDocument,
  listMatchingPoolSnapshots,
  restartMatchingPoolSessions
} from './lsp-session-pool-queries'
import {
  awaitWithAbort,
  composeLspSessionKey,
  normalizeLspExecutionHostKey,
  selectHeavyweightEvictionVictims,
  type LspSessionPoolHooks,
  type LspSessionPoolSettings,
  type LspWatchedFileChange
} from './lsp-session-pool-types'

export type { LspSessionPoolHooks, LspSessionPoolSettings }

type PoolSessionTarget = {
  sessionKey: string
  executionHostId: string
  projectRoot: string
  descriptor: LspServerDescriptor
  workspaceBoundary: string | null
}

export class LspSessionPool {
  private readonly sessions = new Map<string, LspManagedSession>()
  private readonly inflightCreations = new Map<string, Promise<LspManagedSession>>()
  private disposed = false

  constructor(private readonly settings: LspSessionPoolSettings) {}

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
    return restartMatchingPoolSessions(this.sessions.values(), filter, signal)
  }

  deliverWatchedFileChanges(
    executionHostId: string,
    changes: readonly LspWatchedFileChange[]
  ): Promise<number> {
    if (this.disposed) {
      return Promise.resolve(0)
    }
    return deliverWatchedFileChangesToPool(this.sessions.values(), executionHostId, changes)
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
      if (options.createIfMissing) {
        throw new Error('LSP session pool is disposed')
      }
      return []
    }
    const hostId = normalizeLspExecutionHostKey(params.executionHostId)
    const workspaceRoot = params.workspaceBoundary ?? params.worktree ?? params.folderPath ?? null
    const trustedWorkspace = await evaluateWorkspaceTrustForDocument({
      evaluator: this.settings.hooks.getWorkspaceTrustEvaluator(),
      executionHostId: hostId,
      workspaceRoot,
      filePath: params.filePath,
      signal: options.signal
    })
    if (this.disposed) {
      if (options.createIfMissing) {
        throw new Error('LSP session pool is disposed')
      }
      return []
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
      descriptors.map((descriptor) =>
        this.resolveSingleDescriptorSession(
          params.filePath,
          workspaceRoot,
          hostId,
          descriptor,
          options
        )
      )
    )
    if (options.signal?.aborted) {
      throw createAbortError(options.signal.reason)
    }
    if (options.createIfMissing) {
      this.assertNotDisposed()
    }
    return collectResolvedDescriptorSessions(descriptors, attempts)
  }

  async dispose(): Promise<void> {
    this.disposed = true
    const active = [...this.sessions.values()]
    const inflight = [...this.inflightCreations.values()]
    this.sessions.clear()
    this.inflightCreations.clear()
    await Promise.allSettled([
      ...active.map((session) => session.stop()),
      ...inflight.map((creation) =>
        creation.then(
          (session) => session.stop(),
          () => undefined
        )
      )
    ])
  }

  private async resolveSingleDescriptorSession(
    filePath: string,
    workspaceRoot: string | null,
    hostId: string,
    descriptor: LspServerDescriptor,
    options: { createIfMissing: boolean; waitForExistingReady?: boolean; signal?: AbortSignal }
  ): Promise<LspManagedSession | null> {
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
    const existing = this.sessions.get(sessionKey)
    if (existing && existing.lifecycleState !== 'stopped') {
      if (options.createIfMissing && options.waitForExistingReady !== false) {
        await existing.ensureReady(options.signal)
      }
      return existing
    }
    if (!options.createIfMissing) {
      return null
    }
    try {
      return await awaitWithAbort(
        this.createPooledSession({
          sessionKey,
          executionHostId: hostId,
          projectRoot: normalizedRoot,
          descriptor,
          workspaceBoundary: workspaceRoot
        }),
        options.signal
      )
    } catch (error) {
      const failedSession = this.sessions.get(sessionKey)
      if (options.waitForExistingReady === false && failedSession && !this.disposed) {
        return failedSession
      }
      throw error
    }
  }

  private createPooledSession(params: PoolSessionTarget): Promise<LspManagedSession> {
    const inflight = this.inflightCreations.get(params.sessionKey)
    if (inflight) {
      return inflight
    }
    const creation = this.buildAndStartSession(params)
    this.inflightCreations.set(params.sessionKey, creation)
    const clear = (): void => {
      if (this.inflightCreations.get(params.sessionKey) === creation) {
        this.inflightCreations.delete(params.sessionKey)
      }
    }
    creation.then(clear, clear)
    return creation
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error('LSP session pool is disposed')
    }
  }

  private async buildAndStartSession(params: PoolSessionTarget): Promise<LspManagedSession> {
    const { sessionKey, executionHostId, projectRoot, descriptor, workspaceBoundary } = params
    this.assertNotDisposed()
    if (descriptor.heavyweight) {
      for (const victim of selectHeavyweightEvictionVictims(
        this.sessions.values(),
        sessionKey,
        this.settings.maxConcurrentHeavyweightSessions
      )) {
        this.sessions.delete(victim.sessionKey)
        await victim.stop()
        this.assertNotDisposed()
      }
    }
    const trustEvaluator = this.settings.hooks.getWorkspaceTrustEvaluator()
    const trust = trustEvaluator
      ? await trustEvaluator({ executionHostId, projectRoot, descriptor })
      : { trusted: true }
    this.assertNotDisposed()
    // Never let an untrusted repo-scoped descriptor override a trusted builtin descriptor.
    const effectiveDescriptor =
      !trust.trusted && descriptor.source === 'workspace'
        ? (this.settings.registry.getDescriptor(descriptor.id, projectRoot, {
            trustedWorkspace: false
          }) ?? descriptor)
        : descriptor

    const session = createPoolManagedSession({
      sessionKey,
      executionHostId,
      projectRoot,
      workspaceBoundary,
      descriptor: effectiveDescriptor,
      trust,
      settings: this.settings,
      onIdleExpired: (idleSession) => {
        if (this.sessions.get(sessionKey) === idleSession) {
          this.sessions.delete(sessionKey)
        }
        void idleSession.stop()
      }
    })

    if (this.disposed) {
      await session.stop()
      throw new Error('LSP session pool is disposed')
    }
    this.sessions.set(sessionKey, session)
    try {
      await session.ensureReady()
      if (this.disposed) {
        this.sessions.delete(sessionKey)
        await session.stop()
        throw new Error('LSP session pool is disposed')
      }
      return session
    } catch (error) {
      if (
        this.sessions.get(sessionKey) === session &&
        (this.disposed || session.lifecycleState === 'stopped')
      ) {
        this.sessions.delete(sessionKey)
      }
      throw error
    }
  }
}
