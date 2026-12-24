import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import {
  normalizeHostFilesystemPath,
  type LspDescriptorRegistry
} from '../descriptor-registry/lsp-descriptor-registry'
import type { LspProcessSpawner } from '../process-launch/lsp-host-process-spawner'
import { UNTRUSTED_LSP_VERDICT } from '../security/lsp-workspace-trust-store-resolver'
import type { LspManagedSession } from './lsp-managed-session'
import { createPoolManagedSession } from './lsp-session-pool-queries'
import {
  composeLspSessionKey,
  selectHeavyweightEvictionVictims,
  type LspSessionPoolHooks,
  type LspSessionPoolSettings,
  type LspSessionSupervisorOptions,
  type LspWorkspaceTrustEvaluation
} from './lsp-session-pool-types'
import { LspSpawnFailureError } from './lsp-session-process-shutdown'
import {
  combineTrustVerdicts,
  evaluateSessionTrustVerdict,
  evaluateSinglePathTrustVerdict,
  resolveSubpathInsideRoot
} from './lsp-session-trust-reconciler'

export type LspCreationSafeguardResolution = {
  effectiveSessionKey: string
  effectiveRoot: string
  effectiveDescriptor: LspServerDescriptor
  trust: LspWorkspaceTrustEvaluation
  untrustedSubpaths: ReadonlySet<string>
}

export function buildSupervisorPoolSettings(params: {
  options: LspSessionSupervisorOptions
  registry: LspDescriptorRegistry
  spawner: LspProcessSpawner
  now: () => number
  hooks: LspSessionPoolHooks
}): LspSessionPoolSettings {
  const { options } = params
  return {
    registry: params.registry,
    spawner: params.spawner,
    probeFs: options.probeFs,
    tsdkProbeFs: options.tsdkProbeFs,
    pythonProbeDeps: options.pythonProbeDeps,
    clangdProbeFs: options.clangdProbeFs,
    rustToolchainProbe: options.rustToolchainProbe,
    maxConcurrentHeavyweightSessions: options.maxConcurrentHeavyweightSessions ?? 4,
    idleShutdownMs: options.idleShutdownMs ?? 180_000,
    initializeTimeoutMs: options.initializeTimeoutMs ?? 30_000,
    defaultRequestTimeoutMs: options.defaultRequestTimeoutMs ?? 30_000,
    shutdownTimeoutMs: options.shutdownTimeoutMs ?? 3_000,
    killFallbackMs: options.killFallbackMs ?? 3_000,
    maxCrashRestarts: options.maxCrashRestarts ?? 4,
    crashWindowMs: options.crashWindowMs ?? 120_000,
    restartBaseDelayMs: options.restartBaseDelayMs ?? 250,
    now: params.now,
    hooks: params.hooks
  }
}

export async function resolveCreationTrustSafeguard(p: {
  sessionKey: string
  executionHostId: string
  projectRoot: string
  filePath?: string
  workspaceRoot?: string | null
  documentTrusted?: boolean
  inheritedUntrustedSubpaths?: Iterable<string>
  descriptor: LspServerDescriptor
  settings: LspSessionPoolSettings
}): Promise<LspCreationSafeguardResolution> {
  const {
    sessionKey,
    executionHostId,
    projectRoot,
    filePath,
    workspaceRoot,
    descriptor,
    settings
  } = p
  const untrustedSubpaths = new Set(p.inheritedUntrustedSubpaths)
  let trust = await evaluateSessionTrustVerdict({
    settings,
    executionHostId,
    projectRoot,
    workspaceBoundary: workspaceRoot,
    untrustedSubpaths,
    descriptor
  })
  const initialSubpath = resolveSubpathInsideRoot(filePath, projectRoot)
  if (initialSubpath) {
    if (!workspaceRoot && p.documentTrusted === false) {
      untrustedSubpaths.add(initialSubpath)
      trust = combineTrustVerdicts(trust, UNTRUSTED_LSP_VERDICT)
    } else if (trust.trusted) {
      const subTrust = await evaluateSinglePathTrustVerdict({
        settings,
        executionHostId,
        targetPath: initialSubpath,
        descriptor
      })
      if (!subTrust.trusted) {
        untrustedSubpaths.add(initialSubpath)
        trust = combineTrustVerdicts(trust, subTrust)
      }
    }
  }
  if (trust.trusted) {
    return {
      effectiveSessionKey: sessionKey,
      effectiveRoot: projectRoot,
      effectiveDescriptor: descriptor,
      trust,
      untrustedSubpaths: new Set()
    }
  }
  if (descriptor.source === 'workspace') {
    const fallback = settings.registry.getDescriptor(descriptor.id, workspaceRoot ?? projectRoot, {
      trustedWorkspace: false
    })
    if (
      !fallback ||
      fallback.source === 'workspace' ||
      fallback.workspaceTrust?.allowUntrustedStaticMode === false
    ) {
      throw new LspSpawnFailureError(
        `Workspace-scoped LSP server "${descriptor.displayName}" is blocked in untrusted workspace`
      )
    }
    const reResolved = filePath
      ? await settings.registry.resolveProjectRoot({
          filePath,
          workspaceRoot,
          descriptor: fallback,
          executionHostId,
          probeFs: settings.probeFs
        })
      : projectRoot
    if (!reResolved) {
      throw new LspSpawnFailureError(
        `No valid project root for fallback LSP server "${fallback.displayName}"`
      )
    }
    const effectiveRoot = normalizeHostFilesystemPath(reResolved)
    const fallbackSubpath = resolveSubpathInsideRoot(filePath, effectiveRoot)
    if (fallbackSubpath && !workspaceRoot && p.documentTrusted === false) {
      untrustedSubpaths.add(fallbackSubpath)
    }
    if (effectiveRoot !== projectRoot) {
      const fbTrust = await evaluateSessionTrustVerdict({
        settings,
        executionHostId,
        projectRoot: effectiveRoot,
        workspaceBoundary: workspaceRoot,
        untrustedSubpaths,
        descriptor: fallback
      })
      trust = combineTrustVerdicts(trust, fbTrust)
    }
    return {
      effectiveSessionKey: composeLspSessionKey(executionHostId, effectiveRoot, fallback.id),
      effectiveRoot,
      effectiveDescriptor: fallback,
      trust,
      untrustedSubpaths
    }
  }
  if (descriptor.workspaceTrust?.allowUntrustedStaticMode === false) {
    throw new LspSpawnFailureError(
      `LSP server "${descriptor.displayName}" requires a trusted workspace`
    )
  }
  return {
    effectiveSessionKey: sessionKey,
    effectiveRoot: projectRoot,
    effectiveDescriptor: descriptor,
    trust,
    untrustedSubpaths
  }
}

export async function buildAndStartPooledSession(params: {
  sessionKey: string
  executionHostId: string
  projectRoot: string
  descriptor: LspServerDescriptor
  context: { filePath?: string; workspaceRoot?: string | null; documentTrusted?: boolean }
  sessions: Map<string, LspManagedSession>
  inflightCreations: Map<string, Promise<LspManagedSession>>
  inflightTransitions: Map<string, Promise<LspManagedSession | null>>
  settings: LspSessionPoolSettings
  assertNotDisposed: () => void
  isDisposed: () => boolean
}): Promise<LspManagedSession> {
  const { sessionKey, executionHostId, projectRoot, descriptor, context, sessions, settings } =
    params
  params.assertNotDisposed()
  const safeguarded = await resolveCreationTrustSafeguard({
    sessionKey,
    executionHostId,
    projectRoot,
    filePath: context.filePath,
    workspaceRoot: context.workspaceRoot,
    documentTrusted: context.documentTrusted,
    descriptor,
    settings
  })
  params.assertNotDisposed()
  const { effectiveSessionKey, effectiveRoot, effectiveDescriptor, trust, untrustedSubpaths } =
    safeguarded
  const activeTransition = params.inflightTransitions.get(effectiveSessionKey)
  if (activeTransition) {
    const transitioned = await activeTransition
    params.assertNotDisposed()
    if (transitioned && transitioned.lifecycleState !== 'stopped') {
      return transitioned
    }
  }
  if (effectiveSessionKey !== sessionKey) {
    const existingEffective = sessions.get(effectiveSessionKey)
    if (existingEffective && existingEffective.lifecycleState !== 'stopped') {
      void existingEffective.ensureReady().catch(() => undefined)
      return existingEffective
    }
    const inflightEffective = params.inflightCreations.get(effectiveSessionKey)
    if (inflightEffective) {
      return inflightEffective
    }
  }
  if (effectiveDescriptor.heavyweight) {
    for (const victim of selectHeavyweightEvictionVictims(
      sessions.values(),
      effectiveSessionKey,
      settings.maxConcurrentHeavyweightSessions
    )) {
      sessions.delete(victim.sessionKey)
      await victim.stop()
      params.assertNotDisposed()
    }
  }
  const session = createPoolManagedSession({
    sessionKey: effectiveSessionKey,
    executionHostId,
    projectRoot: effectiveRoot,
    workspaceBoundary: context.workspaceRoot
      ? normalizeHostFilesystemPath(context.workspaceRoot)
      : undefined,
    untrustedSubpaths,
    descriptor: effectiveDescriptor,
    trust,
    settings,
    allSessions: () => sessions.values(),
    onIdleExpired: (idle) => {
      if (sessions.get(effectiveSessionKey) === idle) {
        sessions.delete(effectiveSessionKey)
      }
      void idle.stop()
    }
  })
  if (params.isDisposed()) {
    await session.stop()
    throw new Error('LSP session pool is disposed')
  }
  const raced = sessions.get(effectiveSessionKey)
  if (raced && raced !== session && raced.lifecycleState !== 'stopped') {
    await session.stop()
    void raced.ensureReady().catch(() => undefined)
    return raced
  }
  sessions.set(effectiveSessionKey, session)
  const ready = session.ensureReady()
  ready.then(
    () => {
      if (params.isDisposed()) {
        if (sessions.get(effectiveSessionKey) === session) {
          sessions.delete(effectiveSessionKey)
        }
        void session.stop()
      }
    },
    () => {
      if (
        sessions.get(effectiveSessionKey) === session &&
        (params.isDisposed() || session.lifecycleState === 'stopped')
      ) {
        sessions.delete(effectiveSessionKey)
      }
    }
  )
  return session
}
