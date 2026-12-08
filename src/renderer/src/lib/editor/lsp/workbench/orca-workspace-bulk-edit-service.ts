import { toast } from 'sonner'
import type {
  LspChangeAnnotation,
  LspRenamedPathEntry,
  LspTextEdit,
  LspWorkspaceEdit,
  LspWorkspaceEditPrecondition
} from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { editorMoveOwnerFromContext } from '@/lib/editor/file-operations/open-editor-move-owner'
import { remapOpenEditorTabsForPathChange } from '@/lib/editor/file-operations/remap-open-editor-tabs-for-path-change'
import { resolveWorkspaceDirectory } from '@/lib/workspace/paths/workspace-directory'
import { worktreeIdFromRuntimeSelector } from '@/runtime/rpc/targets/runtime-worktree-selector'
import { useAppStore } from '@/store/index'
import type {
  LspModelContext,
  LspWorkspaceEditApplier,
  LspWorkspaceEditApplyContext
} from '../monaco-bridge/lsp-model-context-store'
import {
  lspUriToFilePath,
  normalizeLspUriForMatch
} from '../monaco-bridge/lsp-monaco-protocol-codec'
import type { MonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'
import { confirmWorkspaceEditWithDialog } from './WorkspaceEditConfirmationDialog'
import { findCrossWindowDirtyWorkspaceEditConflict } from './workspace-edit-cross-window-dirty-guard'
import {
  applyEditBatchToOpenBufferTarget,
  doesOpenFileMatchRoute,
  prevalidateOpenBufferEditBatch,
  resolveOpenBufferTargetForUri,
  type ResolvedOpenBufferTarget
} from './workspace-edit-open-buffer-targets'
import {
  collectConfirmationAnnotations,
  collectEditorBaselinePreconditions,
  collectOrderedWorkspaceChanges,
  findConcurrentlyChangedModels,
  mergeWorkspaceEditPreconditions,
  snapshotOpenBufferModelVersions,
  VirtualOpenUriRemapper
} from './workspace-edit-renderer-preconditions'

export type OrcaWorkspaceBulkEditServiceOptions = {
  registry: MonacoLspCapabilityRegistry
  preconditionsProvider?: (
    context: LspModelContext,
    edit: LspWorkspaceEdit
  ) => LspWorkspaceEditPrecondition[]
  confirmAnnotatedEdit?: (
    annotations: readonly LspChangeAnnotation[],
    label?: string
  ) => Promise<boolean> | boolean
  onConflictToast?: (message: string) => void
}

type PlannedOpenBufferBatch = {
  readonly target: ResolvedOpenBufferTarget
  readonly expectedVersion: number | null
  readonly edits: readonly LspTextEdit[]
}

function resolveRemapWorkspaceScope(context: LspModelContext): {
  worktreeId: string | undefined
  worktreePath: string
} {
  const state = useAppStore.getState()
  const rawWorktreeId = context.worktree
    ? worktreeIdFromRuntimeSelector(context.worktree)
    : undefined
  if (rawWorktreeId) {
    const resolvedDir =
      resolveWorkspaceDirectory(state, rawWorktreeId, context.route.at) ?? context.folderPath ?? ''
    return { worktreeId: rawWorktreeId, worktreePath: resolvedDir }
  }
  if (context.folderPath) {
    const matchingTab = state.openFiles?.find(
      (file) =>
        doesOpenFileMatchRoute(state, file, context.route) &&
        resolveWorkspaceDirectory(state, file.worktreeId, context.route.at) === context.folderPath
    )
    return { worktreeId: matchingTab?.worktreeId, worktreePath: context.folderPath }
  }
  return { worktreeId: undefined, worktreePath: context.worktree ?? '' }
}

export class OrcaWorkspaceBulkEditService {
  private readonly registry: MonacoLspCapabilityRegistry
  private readonly preconditionsProvider?: (
    context: LspModelContext,
    edit: LspWorkspaceEdit
  ) => LspWorkspaceEditPrecondition[]
  private readonly confirmAnnotatedEdit: (
    annotations: readonly LspChangeAnnotation[],
    label?: string
  ) => Promise<boolean> | boolean
  private readonly notifyConflict: (message: string) => void

  constructor(options: OrcaWorkspaceBulkEditServiceOptions) {
    this.registry = options.registry
    this.preconditionsProvider = options.preconditionsProvider
    this.confirmAnnotatedEdit = options.confirmAnnotatedEdit ?? confirmWorkspaceEditWithDialog
    this.notifyConflict = options.onConflictToast ?? ((message) => void toast.error(message))
  }

  asApplier(): LspWorkspaceEditApplier {
    return (params) => this.applyWorkspaceEdit(params)
  }

  async applyWorkspaceEdit(
    params: LspWorkspaceEditApplyContext & {
      preconditions?: readonly LspWorkspaceEditPrecondition[]
    }
  ): Promise<boolean> {
    const { context, model, edit, label } = params
    const ordered = collectOrderedWorkspaceChanges(edit)
    if (ordered.length === 0) {
      return true
    }

    const crossWindowDirtyConflict = await findCrossWindowDirtyWorkspaceEditConflict(
      context,
      ordered
    )
    if (crossWindowDirtyConflict) {
      this.notifyConflict(crossWindowDirtyConflict)
      return false
    }

    const targetsByInitialKey = new Map<string, ResolvedOpenBufferTarget>()
    const uriRemapper = new VirtualOpenUriRemapper()
    const openBufferBatches: PlannedOpenBufferBatch[] = []
    const openBufferPathSet = new Set<string>()
    let hasUnopenedDiskTextEdits = false
    let hasResourceOperations = false

    const resolveTarget = (docUri: string): ResolvedOpenBufferTarget => {
      const initialUri = uriRemapper.resolveInitialOpenUri(docUri)
      if (!initialUri) {
        return {
          targetKey: normalizeLspUriForMatch(docUri),
          filePath: lspUriToFilePath(docUri),
          models: [],
          writableTabs: [],
          draftOnlyTabs: [],
          isOpenBuffer: false
        }
      }
      const initialKey = normalizeLspUriForMatch(initialUri)
      let target = targetsByInitialKey.get(initialKey)
      if (!target) {
        target = resolveOpenBufferTargetForUri(this.registry, context, model, initialUri)
        targetsByInitialKey.set(initialKey, target)
      }
      return target
    }

    for (const op of ordered) {
      if ('kind' in op) {
        hasResourceOperations = true
        if (op.kind === 'rename') {
          for (const openPath of uriRemapper.collectInitialOpenBufferPathsMatchingOrUnder(
            this.registry,
            context,
            model,
            op.oldUri
          )) {
            openBufferPathSet.add(openPath)
          }
          uriRemapper.recordRename(op.oldUri, op.newUri)
        } else if (op.kind === 'delete') {
          uriRemapper.recordDelete(op.uri, op.options?.recursive === true)
        }
        continue
      }
      if (op.edits.length === 0) {
        continue
      }
      const target = resolveTarget(op.textDocument.uri)
      if (target.isOpenBuffer) {
        openBufferPathSet.add(target.filePath)
        openBufferBatches.push({
          target,
          expectedVersion: op.textDocument.version,
          edits: op.edits
        })
      } else {
        hasUnopenedDiskTextEdits = true
      }
    }

    const validatedFirstBatchKeys = new Set<string>()
    for (const batch of openBufferBatches) {
      const isFirst = !validatedFirstBatchKeys.has(batch.target.targetKey)
      validatedFirstBatchKeys.add(batch.target.targetKey)
      const failure = prevalidateOpenBufferEditBatch(
        batch.target,
        batch.expectedVersion,
        batch.edits,
        isFirst
      )
      if (failure) {
        this.notifyConflict(failure)
        return false
      }
    }

    const capturedVersions = snapshotOpenBufferModelVersions(openBufferBatches)
    const confirmationAnnotations = collectConfirmationAnnotations(edit, ordered)
    if (confirmationAnnotations.length > 0) {
      const confirmed = await this.confirmAnnotatedEdit(confirmationAnnotations, label)
      if (!confirmed) {
        return false
      }
      const postConfirmDrift = findConcurrentlyChangedModels(capturedVersions)
      if (postConfirmDrift.paths.length > 0) {
        this.notifyConflict(
          `Workspace edit aborted: "${postConfirmDrift.paths[0]}" changed while awaiting confirmation.`
        )
        return false
      }
    }

    let renamedPaths: LspRenamedPathEntry[] = []
    if (hasUnopenedDiskTextEdits || hasResourceOperations) {
      const preconditions = mergeWorkspaceEditPreconditions(
        collectEditorBaselinePreconditions(context, ordered),
        this.preconditionsProvider?.(context, edit) ?? [],
        params.preconditions ?? []
      )
      try {
        const diskOutcome = await this.registry.client.applyWorkspaceEdit(context.route, {
          ...(context.worktree ? { worktree: context.worktree } : {}),
          ...(context.folderPath ? { folderPath: context.folderPath } : {}),
          edit,
          ...(openBufferPathSet.size > 0 ? { openBufferPaths: [...openBufferPathSet] } : {}),
          ...(preconditions.length > 0 ? { preconditions } : {})
        })
        if (!diskOutcome.applied) {
          this.notifyConflict(
            diskOutcome.conflictReason ||
              'Workspace edit was aborted because files on disk changed.'
          )
          return false
        }
        renamedPaths = diskOutcome.renamedPaths
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        this.notifyConflict(`Failed to apply workspace edit on disk: ${reason}`)
        return false
      }
    }

    const postRpcDrift = findConcurrentlyChangedModels(capturedVersions)
    if (postRpcDrift.paths.length > 0) {
      this.notifyConflict(
        `Skipped stale workspace edits in open buffer(s) modified during apply: ${postRpcDrift.paths.join(', ')}`
      )
      if (!hasUnopenedDiskTextEdits && !hasResourceOperations) {
        return false
      }
    }

    const editSource = label ? `lsp.workspaceEdit:${label}` : 'lsp.workspaceEdit'
    for (const batch of openBufferBatches) {
      applyEditBatchToOpenBufferTarget(
        this.registry,
        batch.target,
        batch.edits,
        editSource,
        postRpcDrift.models
      )
    }

    if (renamedPaths.length > 0) {
      const { worktreeId, worktreePath } = resolveRemapWorkspaceScope(context)
      const owner = editorMoveOwnerFromContext(
        { target: context.route.target, expectedExecutionHostId: context.route.at },
        worktreeId
      )
      for (const { fromPath, toPath } of renamedPaths) {
        const remapResult = remapOpenEditorTabsForPathChange({
          fromPath,
          toPath,
          worktreePath,
          worktreeId,
          owner
        })
        if (!remapResult.ok) {
          this.notifyConflict(
            `Renamed "${fromPath}" on disk, but failed to remap open tab (${remapResult.reason}).`
          )
        }
      }
    }

    return true
  }
}

export function createOrcaWorkspaceBulkEditApplier(
  options: OrcaWorkspaceBulkEditServiceOptions
): LspWorkspaceEditApplier {
  return new OrcaWorkspaceBulkEditService(options).asApplier()
}
