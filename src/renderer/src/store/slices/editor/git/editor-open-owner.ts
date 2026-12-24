import type { AppState } from '../../../types'
import type { EditorOpenTargetOptions } from '../types/open-file'
import '@/lib/editor/file-operations/editor-file-operation-owner'
import { captureEditorFileOperationProvenance } from '@/lib/editor/file-operations/editor-file-operation-provenance'
import { resolveDiffRuntimeEnvironmentId } from './diff-runtime-owner'
import { parseExecutionHostId } from '../../../../../../shared/execution-host/execution-host'

export function editorOpenOwner(
  state: AppState,
  worktreeId: string,
  options?: EditorOpenTargetOptions
) {
  const capture = () =>
    captureEditorFileOperationProvenance(
      state,
      worktreeId,
      options?.runtimeEnvironmentId,
      options?.runtimeEnvironmentId !== undefined,
      options?.executionHostId
    )
  let operationProvenance
  if (options?.executionHostId) {
    operationProvenance = capture()
  } else {
    try {
      operationProvenance = capture()
    } catch {
      /* Legacy records can precede their catalog. */
    }
  }
  const host = parseExecutionHostId(operationProvenance?.generation.route.executionHostId)
  const runtimeEnvironmentId =
    operationProvenance?.generation.route.runtimeEnvironmentId ??
    resolveDiffRuntimeEnvironmentId(state, worktreeId, options?.runtimeEnvironmentId)

  return {
    runtimeEnvironmentId,
    ...(operationProvenance ? { operationProvenance } : {}),
    ...(host?.kind === 'ssh' && !runtimeEnvironmentId ? { externalSshTargetId: host.targetId } : {})
  }
}

/** Host is content identity; placement never changes an editor's id. */
export function qualifyEditorContentId(
  id: string,
  runtimeEnvironmentId?: string | null,
  executionHostId?: string
): string {
  const owner = executionHostId?.startsWith('ssh:') ? executionHostId : runtimeEnvironmentId
  return owner ? `${id}::owner::${encodeURIComponent(owner)}` : id
}
