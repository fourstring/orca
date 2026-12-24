import type { LspManagedSession } from './lsp-managed-session'
import {
  resolveCreationTrustSafeguard,
  type LspCreationSafeguardResolution
} from './lsp-session-pool-creation'
import { createPoolManagedSession, isPromiseLike } from './lsp-session-pool-queries'
import {
  awaitWithAbort,
  selectHeavyweightEvictionVictims,
  type LspSessionPoolSettings
} from './lsp-session-pool-types'
import { LspSpawnFailureError } from './lsp-session-process-shutdown'
import {
  evaluateSessionTrustVerdict,
  evaluateSinglePathTrustVerdict,
  resolveSubpathInsideRoot
} from './lsp-session-trust-reconciler'

export function scheduleSessionTrustTransition(params: {
  existing: LspManagedSession
  sessions: Map<string, LspManagedSession>
  inflightCreations: Map<string, Promise<LspManagedSession>>
  inflightTransitions: Map<string, Promise<LspManagedSession | null>>
  settings: LspSessionPoolSettings
  isDisposed: () => boolean
}): Promise<LspManagedSession | null> {
  const key = params.existing.sessionKey
  const active = params.inflightTransitions.get(key)
  if (active) {
    return active
  }
  const run = performSerializedTrustTransition(params)
  params.inflightTransitions.set(key, run)
  const clear = (): void => {
    if (params.inflightTransitions.get(key) === run) {
      params.inflightTransitions.delete(key)
    }
  }
  run.then(clear, clear)
  return run
}

export async function resolveExistingPooledSession(params: {
  existing: LspManagedSession
  filePath: string
  sessions: Map<string, LspManagedSession>
  inflightCreations: Map<string, Promise<LspManagedSession>>
  inflightTransitions: Map<string, Promise<LspManagedSession | null>>
  settings: LspSessionPoolSettings
  assertNotDisposed: () => void
  isDisposed: () => boolean
  options: { createIfMissing: boolean; waitForExistingReady?: boolean; signal?: AbortSignal }
}): Promise<LspManagedSession | null> {
  const { existing, filePath, settings, assertNotDisposed, options } = params
  if (existing.trustedWorkspace) {
    const subpath = resolveSubpathInsideRoot(filePath, existing.projectRoot)
    if (subpath && !existing.untrustedSubpaths.has(subpath)) {
      const subCheck = evaluateSinglePathTrustVerdict({
        settings,
        executionHostId: existing.executionHostId,
        targetPath: subpath,
        descriptor: existing.descriptor
      })
      const subVerdict = isPromiseLike(subCheck)
        ? await awaitWithAbort(subCheck, options.signal)
        : subCheck
      assertNotDisposed()
      if (!subVerdict.trusted) {
        existing.untrustedSubpaths.add(subpath)
      }
    }
  }

  const rootTrustCheck = evaluateSessionTrustVerdict({
    settings,
    executionHostId: existing.executionHostId,
    projectRoot: existing.projectRoot,
    workspaceBoundary: existing.workspaceBoundary,
    untrustedSubpaths: existing.untrustedSubpaths,
    descriptor: existing.descriptor
  })
  const rootTrust = isPromiseLike(rootTrustCheck)
    ? await awaitWithAbort(rootTrustCheck, options.signal)
    : rootTrustCheck
  assertNotDisposed()

  const desired = settings.registry.getDescriptor(
    existing.descriptor.id,
    existing.workspaceBoundary ?? existing.projectRoot,
    { trustedWorkspace: rootTrust.trusted }
  )
  if (
    existing.trustedWorkspace !== rootTrust.trusted ||
    (desired !== undefined && desired.source !== existing.descriptor.source)
  ) {
    if (!options.createIfMissing) {
      if (existing.trustedWorkspace) {
        void scheduleSessionTrustTransition({
          existing,
          sessions: params.sessions,
          inflightCreations: params.inflightCreations,
          inflightTransitions: params.inflightTransitions,
          settings,
          isDisposed: params.isDisposed
        }).catch(() => undefined)
        return null
      }
      return existing
    }
    return awaitWithAbort(
      scheduleSessionTrustTransition({
        existing,
        sessions: params.sessions,
        inflightCreations: params.inflightCreations,
        inflightTransitions: params.inflightTransitions,
        settings,
        isDisposed: params.isDisposed
      }),
      options.signal
    )
  }
  if (options.createIfMissing && options.waitForExistingReady !== false) {
    await existing.ensureReady(options.signal)
  }
  return existing
}

async function performSerializedTrustTransition(params: {
  existing: LspManagedSession
  sessions: Map<string, LspManagedSession>
  inflightCreations: Map<string, Promise<LspManagedSession>>
  inflightTransitions: Map<string, Promise<LspManagedSession | null>>
  settings: LspSessionPoolSettings
  isDisposed: () => boolean
}): Promise<LspManagedSession | null> {
  const { existing, sessions, inflightCreations, inflightTransitions, settings, isDisposed } =
    params
  if (isDisposed()) {
    return null
  }
  const current = sessions.get(existing.sessionKey)
  if (current && current !== existing && current.lifecycleState !== 'stopped') {
    await current.ensureReady()
    return isDisposed() ? null : current
  }

  const openDocs = existing.exportOpenDocuments()
  if (sessions.get(existing.sessionKey) === existing) {
    sessions.delete(existing.sessionKey)
  }
  await existing.stop()
  if (isDisposed()) {
    return null
  }

  const latestTrust = await evaluateSessionTrustVerdict({
    settings,
    executionHostId: existing.executionHostId,
    projectRoot: existing.projectRoot,
    workspaceBoundary: existing.workspaceBoundary,
    untrustedSubpaths: existing.untrustedSubpaths,
    descriptor: existing.descriptor
  })
  if (isDisposed()) {
    return null
  }
  const desired = settings.registry.getDescriptor(
    existing.descriptor.id,
    existing.workspaceBoundary ?? existing.projectRoot,
    { trustedWorkspace: latestTrust.trusted }
  )
  if (!desired) {
    return null
  }

  let safeguarded: LspCreationSafeguardResolution
  try {
    safeguarded = await resolveCreationTrustSafeguard({
      sessionKey: existing.sessionKey,
      executionHostId: existing.executionHostId,
      projectRoot: existing.projectRoot,
      workspaceRoot: existing.workspaceBoundary ?? null,
      inheritedUntrustedSubpaths: latestTrust.trusted ? undefined : existing.untrustedSubpaths,
      descriptor: desired,
      settings
    })
  } catch (error) {
    if (error instanceof LspSpawnFailureError) {
      return null
    }
    throw error
  }
  if (isDisposed()) {
    return null
  }

  const { effectiveSessionKey, effectiveRoot, effectiveDescriptor, trust, untrustedSubpaths } =
    safeguarded
  if (effectiveSessionKey !== existing.sessionKey) {
    const otherTransition = inflightTransitions.get(effectiveSessionKey)
    if (otherTransition) {
      return otherTransition
    }
  }
  const activeCreation = inflightCreations.get(effectiveSessionKey)
  if (activeCreation) {
    const created = await activeCreation
    await created.ensureReady()
    return isDisposed() ? null : created
  }
  const raced = sessions.get(effectiveSessionKey)
  if (raced && raced.lifecycleState !== 'stopped') {
    await raced.ensureReady()
    return isDisposed() ? null : raced
  }
  if (effectiveDescriptor.heavyweight) {
    for (const victim of selectHeavyweightEvictionVictims(
      sessions.values(),
      effectiveSessionKey,
      settings.maxConcurrentHeavyweightSessions
    )) {
      sessions.delete(victim.sessionKey)
      await victim.stop()
      if (isDisposed()) {
        return null
      }
    }
  }

  const replacement = createPoolManagedSession({
    sessionKey: effectiveSessionKey,
    executionHostId: existing.executionHostId,
    projectRoot: effectiveRoot,
    workspaceBoundary: existing.workspaceBoundary,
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
  replacement.seedOpenDocuments(openDocs)
  if (isDisposed()) {
    await replacement.stop()
    return null
  }
  const lateRaced = sessions.get(effectiveSessionKey)
  if (lateRaced && lateRaced !== replacement && lateRaced.lifecycleState !== 'stopped') {
    await replacement.stop()
    await lateRaced.ensureReady()
    return isDisposed() ? null : lateRaced
  }
  sessions.set(effectiveSessionKey, replacement)
  try {
    await replacement.ensureReady()
    if (isDisposed()) {
      if (sessions.get(effectiveSessionKey) === replacement) {
        sessions.delete(effectiveSessionKey)
      }
      await replacement.stop()
      return null
    }
    return replacement
  } catch (error) {
    if (
      sessions.get(effectiveSessionKey) === replacement &&
      (isDisposed() || replacement.lifecycleState === 'stopped')
    ) {
      sessions.delete(effectiveSessionKey)
    }
    throw error
  }
}
