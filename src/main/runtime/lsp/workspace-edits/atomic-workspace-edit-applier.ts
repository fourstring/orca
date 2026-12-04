import type {
  LspApplyWorkspaceEditParams,
  LspApplyWorkspaceEditResult
} from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { comparablePathKey } from '../descriptor-registry/lsp-project-root-resolver'
import type { LspApplyWorkspaceEditHandler } from '../session-pool/lsp-session-dynamic-capabilities'
import { normalizeLspExecutionHostKey } from '../session-pool/lsp-session-pool-types'
import {
  defaultWorkspaceEditCommitFs,
  executeStagedWorkspaceEditCommit,
  type WorkspaceEditCommitFs
} from './workspace-edit-commit-transaction'
import {
  resolveWorkspaceBoundaryContext,
  type WorkspaceBoundaryContext
} from './workspace-edit-path-guard'
import { buildStagedWorkspaceEditPlan } from './workspace-edit-plan-builder'

export {
  applyUtf16TextEditsPreservingEol,
  detectOriginalLineEnding,
  normalizeLineEndingsToTarget
} from './workspace-edit-utf16-text-edits'
export {
  defaultWorkspaceEditCommitFs,
  type WorkspaceEditCommitFs
} from './workspace-edit-commit-transaction'

export type AtomicWorkspaceEditApplierOptions = {
  fs?: Partial<WorkspaceEditCommitFs>
}

function emptyRejectedResult(conflictReason: string): LspApplyWorkspaceEditResult {
  return {
    applied: false,
    modifiedDiskPaths: [],
    createdPaths: [],
    deletedPaths: [],
    renamedPaths: [],
    conflictReason
  }
}

export class AtomicWorkspaceEditApplier {
  private readonly fs: WorkspaceEditCommitFs
  private readonly workspaceQueues = new Map<string, Promise<void>>()

  constructor(options: AtomicWorkspaceEditApplierOptions = {}) {
    this.fs = { ...defaultWorkspaceEditCommitFs, ...options.fs }
  }

  asHandler(): LspApplyWorkspaceEditHandler {
    return (params) => this.apply(params)
  }

  async apply(
    params: LspApplyWorkspaceEditParams & {
      executionHostId?: string
      workspaceBoundary?: string
    }
  ): Promise<LspApplyWorkspaceEditResult> {
    const rawRoot = params.workspaceBoundary ?? params.worktree ?? params.folderPath
    if (!rawRoot) {
      return emptyRejectedResult('Workspace scope (worktree or folderPath) is required')
    }
    const hostId = normalizeLspExecutionHostKey(params.executionHostId)
    const boundaryOutcome = await resolveWorkspaceBoundaryContext({
      workspaceRoot: rawRoot,
      executionHostId: hostId
    })
    if (!boundaryOutcome.ok) {
      return emptyRejectedResult(boundaryOutcome.reason)
    }

    // Key serialization by canonical (host, realRoot) so RPC applyWorkspaceEdit and server workspace/applyEdit strictly serialize.
    const queueKey = `${hostId}\0${comparablePathKey(boundaryOutcome.boundary.realRoot)}`
    return this.runSerialized(queueKey, () =>
      this.applySerialized(boundaryOutcome.boundary, params)
    )
  }

  private async runSerialized<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.workspaceQueues.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const chained = previous.then(() => current)
    this.workspaceQueues.set(key, chained)
    await previous
    try {
      return await task()
    } finally {
      release()
      if (this.workspaceQueues.get(key) === chained) {
        this.workspaceQueues.delete(key)
      }
    }
  }

  private async applySerialized(
    boundary: WorkspaceBoundaryContext,
    params: LspApplyWorkspaceEditParams
  ): Promise<LspApplyWorkspaceEditResult> {
    let plan: Awaited<ReturnType<typeof buildStagedWorkspaceEditPlan>>
    try {
      plan = await buildStagedWorkspaceEditPlan(params, boundary)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      return emptyRejectedResult(`Failed to prepare workspace edit: ${msg}`)
    }

    if (!plan.ok) {
      return emptyRejectedResult(plan.conflictReason)
    }
    const summary: LspApplyWorkspaceEditResult = {
      applied: true,
      modifiedDiskPaths: plan.modifiedDiskPaths,
      createdPaths: plan.createdPaths,
      deletedPaths: plan.deletedPaths,
      renamedPaths: plan.renamedPaths
    }
    if (plan.steps.length === 0) {
      return summary
    }
    return executeStagedWorkspaceEditCommit(this.fs, boundary, plan.steps, summary)
  }
}
