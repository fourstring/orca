import path from 'node:path'
import type { LspServerDescriptor } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import type { LspSessionStatusSnapshot } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  comparablePathKey,
  isPathInsideWorkspaceRoot,
  isWindowsStylePath,
  normalizeHostFilesystemPath
} from '../descriptor-registry/lsp-project-root-resolver'
import { createAbortError } from '../jsonrpc-framing/jsonrpc-channel-protocol'
import { UNTRUSTED_DISALLOWED_LSP_ARGS } from '../security/lsp-command-trust-boundary'
import { UNTRUSTED_LSP_VERDICT } from '../security/lsp-workspace-trust-store-resolver'
import type { LspManagedSession } from './lsp-managed-session'
import { isPromiseLike } from './lsp-session-pool-queries'
import {
  matchesSessionScopeFilter,
  type LspSessionPoolSettings,
  type LspWorkspaceTrustEvaluation,
  type LspWorkspaceTrustEvaluator
} from './lsp-session-pool-types'
import { scheduleSessionTrustTransition } from './lsp-session-trust-transition'

function normalizeVerdict(verdict: LspWorkspaceTrustEvaluation): LspWorkspaceTrustEvaluation {
  return verdict.trusted
    ? verdict
    : {
        trusted: false,
        disallowedArgs: verdict.disallowedArgs ?? UNTRUSTED_DISALLOWED_LSP_ARGS
      }
}

export function combineTrustVerdicts(
  primary: LspWorkspaceTrustEvaluation,
  secondary: LspWorkspaceTrustEvaluation
): LspWorkspaceTrustEvaluation {
  if (primary.trusted && secondary.trusted) {
    return primary
  }
  return {
    trusted: false,
    disallowedArgs:
      primary.disallowedArgs ?? secondary.disallowedArgs ?? UNTRUSTED_DISALLOWED_LSP_ARGS
  }
}

export function resolveSubpathInsideRoot(
  filePath: string | undefined,
  rootPath: string
): string | null {
  if (!filePath) {
    return null
  }
  const normalizedFile = normalizeHostFilesystemPath(filePath)
  const pathApi = isWindowsStylePath(normalizedFile) ? path.win32 : path.posix
  const docDir = normalizeHostFilesystemPath(pathApi.dirname(normalizedFile))
  const normalizedRoot = normalizeHostFilesystemPath(rootPath)
  if (
    comparablePathKey(docDir) === comparablePathKey(normalizedRoot) ||
    !isPathInsideWorkspaceRoot(docDir, normalizedRoot)
  ) {
    return null
  }
  return docDir
}

export function evaluateSinglePathTrustVerdict(params: {
  settings: LspSessionPoolSettings
  executionHostId: string
  targetPath: string
  descriptor: LspServerDescriptor
}): Promise<LspWorkspaceTrustEvaluation> | LspWorkspaceTrustEvaluation {
  const evaluator = params.settings.hooks.getWorkspaceTrustEvaluator()
  if (!evaluator) {
    return UNTRUSTED_LSP_VERDICT
  }
  const raw = evaluator({
    executionHostId: params.executionHostId,
    projectRoot: normalizeHostFilesystemPath(params.targetPath),
    descriptor: params.descriptor
  })
  return isPromiseLike(raw) ? raw.then(normalizeVerdict) : normalizeVerdict(raw)
}

async function evaluateRemainingPathsAsync(
  evaluator: LspWorkspaceTrustEvaluator,
  params: { executionHostId: string; descriptor: LspServerDescriptor },
  paths: readonly string[],
  startIdx: number,
  pendingFirst: Promise<LspWorkspaceTrustEvaluation>,
  prior: LspWorkspaceTrustEvaluation
): Promise<LspWorkspaceTrustEvaluation> {
  let combined = combineTrustVerdicts(prior, normalizeVerdict(await pendingFirst))
  for (let idx = startIdx + 1; combined.trusted && idx < paths.length; idx += 1) {
    const verdict = await evaluator({
      executionHostId: params.executionHostId,
      projectRoot: paths[idx],
      descriptor: params.descriptor
    })
    combined = combineTrustVerdicts(combined, normalizeVerdict(verdict))
  }
  return combined
}

export function evaluateSessionTrustVerdict(params: {
  settings: LspSessionPoolSettings
  executionHostId: string
  projectRoot: string
  workspaceBoundary?: string | null
  untrustedSubpaths?: Iterable<string>
  descriptor: LspServerDescriptor
}): Promise<LspWorkspaceTrustEvaluation> | LspWorkspaceTrustEvaluation {
  const evaluator = params.settings.hooks.getWorkspaceTrustEvaluator()
  if (!evaluator) {
    return UNTRUSTED_LSP_VERDICT
  }
  const root = normalizeHostFilesystemPath(params.projectRoot)
  const boundary = params.workspaceBoundary
    ? normalizeHostFilesystemPath(params.workspaceBoundary)
    : null
  const paths = [
    root,
    ...(boundary && comparablePathKey(boundary) !== comparablePathKey(root) ? [boundary] : []),
    ...(params.untrustedSubpaths ?? [])
  ]
  let combined: LspWorkspaceTrustEvaluation = { trusted: true }
  for (let idx = 0; idx < paths.length; idx += 1) {
    const raw = evaluator({
      executionHostId: params.executionHostId,
      projectRoot: paths[idx],
      descriptor: params.descriptor
    })
    if (isPromiseLike(raw)) {
      return evaluateRemainingPathsAsync(evaluator, params, paths, idx, raw, combined)
    }
    combined = combineTrustVerdicts(combined, normalizeVerdict(raw))
    if (!combined.trusted) {
      return combined
    }
  }
  return combined
}

export async function restartOrPromotePoolSessions(params: {
  sessions: Map<string, LspManagedSession>
  inflightCreations: Map<string, Promise<LspManagedSession>>
  inflightTransitions: Map<string, Promise<LspManagedSession | null>>
  settings: LspSessionPoolSettings
  isDisposed: () => boolean
  onlyTrustMismatched: boolean
  filter: {
    executionHostId?: string | null
    workspaceRoot?: string | null
    sessionKey?: string
    serverId?: string
  }
  signal?: AbortSignal
}): Promise<LspSessionStatusSnapshot[]> {
  const matching = [...params.sessions.values()].filter(
    (s) => s.lifecycleState !== 'stopped' && matchesSessionScopeFilter(s, params.filter)
  )
  const outcomes = await Promise.allSettled(
    matching.map(async (session): Promise<LspSessionStatusSnapshot | null> => {
      const trust = await evaluateSessionTrustVerdict({
        settings: params.settings,
        executionHostId: session.executionHostId,
        projectRoot: session.projectRoot,
        workspaceBoundary: session.workspaceBoundary,
        untrustedSubpaths: session.untrustedSubpaths,
        descriptor: session.descriptor
      })
      const desired = params.settings.registry.getDescriptor(
        session.descriptor.id,
        session.workspaceBoundary ?? session.projectRoot,
        { trustedWorkspace: trust.trusted }
      )
      const trustChanged =
        trust.trusted !== session.trustedWorkspace || desired?.source !== session.descriptor.source
      if (params.onlyTrustMismatched && !trustChanged) {
        return null
      }
      if (trustChanged) {
        const replaced = await scheduleSessionTrustTransition({
          existing: session,
          sessions: params.sessions,
          inflightCreations: params.inflightCreations,
          inflightTransitions: params.inflightTransitions,
          settings: params.settings,
          isDisposed: params.isDisposed
        })
        return replaced ? replaced.snapshot() : null
      }
      return session.restartManual(params.signal)
    })
  )
  if (params.signal?.aborted) {
    throw createAbortError(params.signal.reason)
  }
  const snapshots: LspSessionStatusSnapshot[] = []
  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled' && outcome.value) {
      snapshots.push(outcome.value)
    }
  }
  return snapshots
}
