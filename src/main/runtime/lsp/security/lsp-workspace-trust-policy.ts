import os from 'node:os'
import { comparablePathKey } from '../descriptor-registry/lsp-project-root-resolver'
import {
  normalizeLspExecutionHostKey,
  type LspWorkspaceTrustEvaluation,
  type LspWorkspaceTrustEvaluator
} from '../session-pool/lsp-session-pool-types'
import {
  isCandidateAllowedInUntrustedWorkspace,
  isPathOrRelativeInsideWorkspace,
  isRelativeCommandOrPath,
  isResolvedBinaryInsideUntrustedWorkspace,
  sanitizeUntrustedCandidateEnv,
  sanitizeUntrustedCommandArgs,
  UNTRUSTED_DISALLOWED_LSP_ARGS
} from './lsp-command-trust-boundary'
import {
  sanitizeUntrustedConfigurationResponse,
  sanitizeUntrustedLspInitializationOptions,
  sanitizeUntrustedLspSettings
} from './lsp-untrusted-payload-sanitizer'
import {
  evaluateOrcaStoreWorkspaceTrust,
  subscribeOrcaStoreTrustInvalidation,
  type LspTrustResolvedWorktreeItem,
  type LspWorkspaceTrustStoreView
} from './lsp-workspace-trust-store-resolver'

export {
  isCandidateAllowedInUntrustedWorkspace,
  isPathOrRelativeInsideWorkspace,
  isRelativeCommandOrPath,
  isResolvedBinaryInsideUntrustedWorkspace,
  sanitizeUntrustedCandidateEnv,
  sanitizeUntrustedCommandArgs,
  sanitizeUntrustedConfigurationResponse,
  sanitizeUntrustedLspInitializationOptions,
  sanitizeUntrustedLspSettings,
  UNTRUSTED_DISALLOWED_LSP_ARGS,
  type LspTrustResolvedWorktreeItem,
  type LspWorkspaceTrustStoreView
}

const DEFAULT_TRUST_CACHE_TTL_MS = 30_000
const DEFAULT_TRUST_CACHE_MAX_ENTRIES = 512

export type LspWorkspaceTrustPolicyOptions = {
  readonly getStore: () => LspWorkspaceTrustStoreView | null | undefined
  readonly listResolvedWorktrees?: () => Promise<readonly LspTrustResolvedWorktreeItem[]>
  readonly onWorktreeRecorded?: () => void
  readonly homePaths?: readonly (string | null | undefined)[]
  readonly ttlMs?: number
  readonly maxEntries?: number
  readonly now?: () => number
}

type CachedTrustEntry = {
  readonly verdict: LspWorkspaceTrustEvaluation
  readonly cachedAt: number
}

export class LspWorkspaceTrustPolicy {
  private readonly getStore: LspWorkspaceTrustPolicyOptions['getStore']
  private readonly listResolvedWorktrees?: LspWorkspaceTrustPolicyOptions['listResolvedWorktrees']
  private readonly onWorktreeRecorded?: LspWorkspaceTrustPolicyOptions['onWorktreeRecorded']
  private readonly homePaths: readonly (string | null | undefined)[]
  private readonly ttlMs: number
  private readonly maxEntries: number
  private readonly now: () => number
  private readonly cache = new Map<string, CachedTrustEntry>()
  private readonly knownWorktrees = new Map<string, LspTrustResolvedWorktreeItem>()
  private readonly inflight = new Map<string, Promise<LspWorkspaceTrustEvaluation>>()
  private generation = 0

  constructor(options: LspWorkspaceTrustPolicyOptions) {
    this.getStore = options.getStore
    this.listResolvedWorktrees = options.listResolvedWorktrees
    this.onWorktreeRecorded = options.onWorktreeRecorded
    this.homePaths = options.homePaths ?? [os.homedir(), process.env.HOME, process.env.USERPROFILE]
    this.ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_TRUST_CACHE_TTL_MS)
    this.maxEntries = Math.max(16, options.maxEntries ?? DEFAULT_TRUST_CACHE_MAX_ENTRIES)
    this.now = options.now ?? (() => Date.now())
  }

  get cachedEntryCount(): number {
    return this.cache.size
  }

  createEvaluator(): LspWorkspaceTrustEvaluator {
    return (params) => this.evaluate(params)
  }

  peekCached(executionHostId: string, projectRoot: string): LspWorkspaceTrustEvaluation | null {
    const key = this.composeKey(executionHostId, projectRoot)
    const entry = this.cache.get(key)
    if (!entry) {
      return null
    }
    if (this.ttlMs === 0 || this.now() - entry.cachedAt >= this.ttlMs) {
      this.cache.delete(key)
      return null
    }
    this.cache.delete(key)
    this.cache.set(key, entry)
    return entry.verdict
  }

  recordKnownWorktree(item: { executionHostId: string; repoId: string; path: string }): boolean {
    const hostId = normalizeLspExecutionHostKey(item.executionHostId)
    const key = this.composeKey(hostId, item.path)
    const existing = this.knownWorktrees.get(key)
    const changed = !existing || existing.repoId !== item.repoId
    this.knownWorktrees.delete(key)
    if (this.knownWorktrees.size >= this.maxEntries) {
      const oldest = this.knownWorktrees.keys().next().value
      if (oldest !== undefined) {
        this.knownWorktrees.delete(oldest)
      }
    }
    this.knownWorktrees.set(key, { repoId: item.repoId, path: item.path, hostId })
    if (changed) {
      this.invalidateWorkspace(hostId, item.path)
      this.onWorktreeRecorded?.()
    }
    return changed
  }

  evaluate(params: {
    executionHostId: string
    projectRoot: string
  }): Promise<LspWorkspaceTrustEvaluation> | LspWorkspaceTrustEvaluation {
    const cached = this.peekCached(params.executionHostId, params.projectRoot)
    if (cached) {
      return cached
    }
    const syncOutcome = evaluateOrcaStoreWorkspaceTrust({
      store: this.getStore(),
      rawHostId: params.executionHostId,
      projectRoot: params.projectRoot,
      homePaths: this.homePaths,
      extraWorktrees: [...this.knownWorktrees.values()]
    })
    if (syncOutcome.matched || !this.listResolvedWorktrees) {
      this.storeCached(params.executionHostId, params.projectRoot, syncOutcome.verdict)
      return syncOutcome.verdict
    }
    return this.evaluateWithAsyncWorktrees(params.executionHostId, params.projectRoot)
  }

  invalidateWorkspace(executionHostId: string, workspaceRoot: string): void {
    this.generation += 1
    const hostId = normalizeLspExecutionHostKey(executionHostId)
    const rootKey = comparablePathKey(workspaceRoot)
    const matchesTarget = (key: string): boolean => {
      const sep = key.indexOf('\0')
      if (sep === -1 || key.slice(0, sep) !== hostId) {
        return false
      }
      const cachedPathKey = key.slice(sep + 1)
      return (
        cachedPathKey === rootKey ||
        cachedPathKey.startsWith(`${rootKey}/`) ||
        rootKey.startsWith(`${cachedPathKey}/`)
      )
    }
    for (const key of this.cache.keys()) {
      if (matchesTarget(key)) {
        this.cache.delete(key)
      }
    }
    for (const key of this.inflight.keys()) {
      if (matchesTarget(key)) {
        this.inflight.delete(key)
      }
    }
  }

  invalidateAll(): void {
    this.generation += 1
    this.cache.clear()
    this.inflight.clear()
  }

  bindStoreInvalidation(store: LspWorkspaceTrustStoreView, onInvalidated?: () => void): () => void {
    return subscribeOrcaStoreTrustInvalidation(store, () => {
      this.invalidateAll()
      onInvalidated?.()
    })
  }

  private evaluateWithAsyncWorktrees(
    executionHostId: string,
    projectRoot: string
  ): Promise<LspWorkspaceTrustEvaluation> {
    const key = this.composeKey(executionHostId, projectRoot)
    const pending = this.inflight.get(key)
    if (pending) {
      return pending
    }
    const gen = this.generation
    const run = (async () => {
      const worktrees = await this.listResolvedWorktrees!().catch(() => [])
      const outcome = evaluateOrcaStoreWorkspaceTrust({
        store: this.getStore(),
        rawHostId: executionHostId,
        projectRoot,
        homePaths: this.homePaths,
        extraWorktrees: [...this.knownWorktrees.values(), ...worktrees]
      })
      if (gen === this.generation) {
        this.storeCached(executionHostId, projectRoot, outcome.verdict)
      }
      return outcome.verdict
    })()
    this.inflight.set(key, run)
    const clear = (): void => {
      if (this.inflight.get(key) === run) {
        this.inflight.delete(key)
      }
    }
    run.then(clear, clear)
    return run
  }

  private composeKey(executionHostId: string, projectRoot: string): string {
    return `${normalizeLspExecutionHostKey(executionHostId)}\0${comparablePathKey(projectRoot)}`
  }

  private storeCached(
    executionHostId: string,
    projectRoot: string,
    verdict: LspWorkspaceTrustEvaluation
  ): void {
    if (this.ttlMs === 0) {
      return
    }
    const key = this.composeKey(executionHostId, projectRoot)
    this.cache.delete(key)
    if (this.cache.size >= this.maxEntries) {
      const oldestKey = this.cache.keys().next().value
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey)
      }
    }
    this.cache.set(key, { verdict, cachedAt: this.now() })
  }
}
