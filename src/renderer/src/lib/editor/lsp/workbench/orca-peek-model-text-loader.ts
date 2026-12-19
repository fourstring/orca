import type * as Monaco from 'monaco-editor'
import { detectLanguage } from '../../../../../../shared/editor-language/editor-language-detect'
import {
  LOCAL_EXECUTION_HOST_ID,
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../../../shared/execution-host/execution-host'
import { relativePathInsideRoot } from '../../../../../../shared/file-access/cross-platform-path'
import { parseWorkspaceKey } from '../../../../../../shared/workspace/identity/workspace-scope'
import type { RuntimeClientTarget } from '../../../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { useAppStore } from '../../../../store/index'
import { resolveWorkspaceDirectory } from '../../../workspace/paths/workspace-directory'
import { getConnectionIdForFile } from '../../../workspace/ownership/connection-context'
import { getRuntimeTargetForFileOwner } from '../../../files/access/file-owner-runtime-target'
import { readRuntimeFileContent } from '../../../../runtime/files/reads/runtime-file-read-client'
import { toRuntimeWorktreeSelector } from '../../../../runtime/rpc/targets/runtime-worktree-selector'
import type { HostRoute } from '../../../../runtime/rpc/targets/runtime-client-target'
import {
  getLspRuntimeClient,
  LOCAL_LSP_HOST_ROUTE,
  type LspRuntimeClient
} from '../../../../runtime/lsp/lsp-runtime-client'
import {
  getLspExternalDefinitionAllowanceCache,
  type LspExternalDefinitionAllowanceCache
} from '../monaco-bridge/lsp-model-context-store'
import { getMonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'
import { lspUriToFilePath } from '../monaco-bridge/lsp-monaco-protocol-codec'
import {
  isSupportedLspNavigationResource,
  lookupExternalDefinitionAllowance
} from './lsp-target-file-locator'

export type PeekLoadedModelContent = {
  text: string
  languageId: string
  readOnly: true
}

export type OrcaPeekModelTextLoader = (resource: Monaco.Uri) => Promise<PeekLoadedModelContent>

type WorkspaceCandidate = {
  worktreeId: string
  workspaceRoot: string | null
  route: HostRoute
  target: RuntimeClientTarget
  executionHostId: ExecutionHostId
}

function resolveCandidateWorkspaces(filePath: string): WorkspaceCandidate[] {
  const state = useAppStore.getState()
  const candidates: WorkspaceCandidate[] = []
  const seenKeys = new Set<string>()

  const pushCandidate = (candidate: WorkspaceCandidate): void => {
    const key = `${candidate.executionHostId}\0${candidate.worktreeId}\0${candidate.workspaceRoot ?? ''}`
    if (!seenKeys.has(key)) {
      seenKeys.add(key)
      candidates.push(candidate)
    }
  }

  try {
    const registry = getMonacoLspCapabilityRegistry()
    for (const { context } of registry.modelContexts.getAllEntries()) {
      const target: RuntimeClientTarget =
        context.route.target.kind === 'environment' ? context.route.target : { kind: 'local' }
      const executionHostId: ExecutionHostId =
        target.kind === 'environment'
          ? toRuntimeExecutionHostId(target.environmentId)
          : context.route.at
      const matchingOpenFile = state.openFiles?.find((entry) => entry.filePath === context.filePath)
      const worktreeId = matchingOpenFile?.worktreeId ?? state.activeWorktreeId ?? ''
      const workspaceRoot =
        context.folderPath ??
        (worktreeId ? resolveWorkspaceDirectory(state, worktreeId, executionHostId) : null) ??
        context.worktree ??
        null
      if (worktreeId || workspaceRoot) {
        pushCandidate({
          worktreeId,
          workspaceRoot,
          route: context.route,
          target,
          executionHostId
        })
      }
    }
  } catch {
    // Registry may not be initialized in isolated unit tests.
  }

  const activeWorktreeId = state.activeWorktreeId
  if (activeWorktreeId) {
    const target = getRuntimeTargetForFileOwner(state, activeWorktreeId, undefined) ?? {
      kind: 'local'
    }
    const executionHostId: ExecutionHostId =
      target.kind === 'environment'
        ? toRuntimeExecutionHostId(target.environmentId)
        : LOCAL_EXECUTION_HOST_ID
    const route: HostRoute =
      target.kind === 'environment' ? { target, at: LOCAL_EXECUTION_HOST_ID } : LOCAL_LSP_HOST_ROUTE
    const workspaceRoot =
      resolveWorkspaceDirectory(state, activeWorktreeId, executionHostId) ??
      resolveWorkspaceDirectory(state, activeWorktreeId)
    pushCandidate({
      worktreeId: activeWorktreeId,
      workspaceRoot,
      route,
      target,
      executionHostId
    })
  }

  // Sort candidates whose workspace root contains filePath first.
  candidates.sort((a, b) => {
    const aIn =
      a.workspaceRoot && relativePathInsideRoot(a.workspaceRoot, filePath) !== null ? 0 : 1
    const bIn =
      b.workspaceRoot && relativePathInsideRoot(b.workspaceRoot, filePath) !== null ? 0 : 1
    return aIn - bIn
  })

  return candidates
}

async function readExternalAllowedPeekFile(params: {
  client: LspRuntimeClient
  allowanceCache: LspExternalDefinitionAllowanceCache
  candidate: WorkspaceCandidate | undefined
  filePath: string
}): Promise<PeekLoadedModelContent | null> {
  const { client, allowanceCache, candidate, filePath } = params
  const route = candidate?.route ?? LOCAL_LSP_HOST_ROUTE
  const allowance = lookupExternalDefinitionAllowance(allowanceCache, route, filePath)
  if (!allowance) {
    return null
  }
  const worktreeId = candidate?.worktreeId
  const scope = worktreeId ? parseWorkspaceKey(worktreeId) : null
  const folderPath = scope?.type === 'folder' ? candidate?.workspaceRoot : null
  const worktree =
    scope?.type !== 'folder' && worktreeId ? toRuntimeWorktreeSelector(worktreeId) : undefined

  const response = await client.readExternalDefinition(route, {
    filePath,
    allowanceToken: allowance.token,
    ...(folderPath ? { folderPath } : {}),
    ...(worktree ? { worktree } : {})
  })
  if (response.isBinary) {
    throw new Error(`Binary file cannot be previewed in Peek: ${filePath}`)
  }
  return {
    text: response.content,
    languageId: detectLanguage(filePath, response.content),
    readOnly: true
  }
}

export function createDefaultOrcaPeekModelTextLoader(deps?: {
  client?: LspRuntimeClient
  allowanceCache?: LspExternalDefinitionAllowanceCache
}): OrcaPeekModelTextLoader {
  return async (resource: Monaco.Uri): Promise<PeekLoadedModelContent> => {
    if (!isSupportedLspNavigationResource(resource)) {
      throw new Error(`Unsupported Peek resource scheme: ${resource.scheme}`)
    }
    const filePath = lspUriToFilePath(resource.toString())
    const candidates = resolveCandidateWorkspaces(filePath)
    const client = deps?.client ?? getLspRuntimeClient()
    const allowanceCache = deps?.allowanceCache ?? getLspExternalDefinitionAllowanceCache()

    for (const candidate of candidates) {
      if (!candidate.workspaceRoot) {
        continue
      }
      const relativePath = relativePathInsideRoot(candidate.workspaceRoot, filePath)
      if (relativePath === null || relativePath.length === 0) {
        continue
      }
      const connectionId =
        getConnectionIdForFile(candidate.worktreeId || null, filePath) ?? undefined
      const result = await readRuntimeFileContent({
        target: candidate.target,
        filePath,
        relativePath,
        worktreeId: candidate.worktreeId || undefined,
        connectionId,
        pageOversizedBinary: false
      })
      if (result.isBinary) {
        throw new Error(`Binary file cannot be previewed in Peek: ${filePath}`)
      }
      return {
        text: result.content,
        languageId: detectLanguage(filePath, result.content),
        readOnly: true
      }
    }

    const external = await readExternalAllowedPeekFile({
      client,
      allowanceCache,
      candidate: candidates[0],
      filePath
    })
    if (external) {
      return external
    }
    throw new Error(`Model not found and no workspace or external LSP allowance for ${filePath}`)
  }
}
