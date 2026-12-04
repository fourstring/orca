import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { parseWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import type { RuntimeClientTarget } from '../../../../shared/remote-runtime/host-catalog/runtime-client-target'
import { toRuntimeWorktreeSelector } from '../rpc/targets/runtime-worktree-selector'
import type { HostRoute } from '../rpc/targets/runtime-client-target'
import type { RuntimeReadableFileContent } from '../files/runtime-file-client-types'
import { getLspRuntimeClient, LOCAL_LSP_HOST_ROUTE } from './lsp-runtime-client'

export function buildLspRouteForRuntimeTarget(readTarget: RuntimeClientTarget): HostRoute {
  if (readTarget.kind === 'environment') {
    return { target: readTarget, at: LOCAL_EXECUTION_HOST_ID }
  }
  return LOCAL_LSP_HOST_ROUTE
}

export async function readLspExternalDefinitionContent(params: {
  target: RuntimeClientTarget
  filePath: string
  worktreeId?: string
  allowanceToken: string
}): Promise<RuntimeReadableFileContent> {
  const route = buildLspRouteForRuntimeTarget(params.target)
  const scope = params.worktreeId ? parseWorkspaceKey(params.worktreeId) : null
  const worktree =
    scope?.type !== 'folder' && params.worktreeId
      ? toRuntimeWorktreeSelector(params.worktreeId)
      : undefined

  const response = await getLspRuntimeClient().readExternalDefinition(route, {
    filePath: params.filePath,
    allowanceToken: params.allowanceToken,
    ...(worktree ? { worktree } : {})
  })
  return {
    content: response.content,
    isBinary: response.isBinary,
    readOnly: true
  }
}
