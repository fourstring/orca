import {
  LspApplyWorkspaceEditParamsSchema,
  LspEnsureSessionParamsSchema,
  LspEventsSubscribeParamsSchema,
  LspNotifyParamsSchema,
  LspReadExternalDefinitionParamsSchema,
  LspRequestParamsSchema,
  LspRestartSessionParamsSchema,
  LspStatusListParamsSchema,
  LspSyncDocumentParamsSchema
} from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { getRuntimeLspSupervisor } from '../../../lsp/runtime-lsp-supervisor-registry'
import { syncWorkspaceCustomLspForRoot } from '../../../lsp/descriptor-registry/runtime-custom-lsp-sync'
import { LspDocumentSyncQueue } from '../../../lsp/session-pool/lsp-session-document-tracker'
import { FORBIDDEN_CLIENT_LSP_METHODS } from '../../../lsp/session-pool/lsp-session-pool-types'
import { defineMethod, defineStreamingMethod, InvalidArgumentError } from '../../core'
import { bindStructuredAgentSessionStream } from '../structured-sessions/subscriptions/structured-agent-session-status-stream'
import { readAllowedExternalDefinitionFile } from './lsp-external-definition-read'
import { resolveLspWorkspaceScope } from './lsp-workspace-scope-resolution'

let lspEventsSubscriptionSeq = 0
const rpcDocumentSyncQueue = new LspDocumentSyncQueue()

function assertAllowedRpcLspMethod(method: string): void {
  if (FORBIDDEN_CLIENT_LSP_METHODS.has(method.trim())) {
    throw new InvalidArgumentError(
      `LSP method "${method}" cannot be called directly; use lifecycle RPCs or lsp.syncDocument`
    )
  }
}

export const LSP_METHODS = [
  defineMethod({
    name: 'lsp.ensureSession',
    permission: 'workspace',
    params: LspEnsureSessionParamsSchema,
    handler: async (params, { runtime, signal }) => {
      const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: true })
      await syncWorkspaceCustomLspForRoot(runtime, scope.workspaceRoot, scope.repoId)
      return getRuntimeLspSupervisor(runtime).ensureSession({
        ...params,
        executionHostId: scope.executionHostId,
        workspaceBoundary: scope.workspaceRoot,
        signal
      })
    }
  }),
  defineMethod({
    name: 'lsp.syncDocument',
    permission: 'workspace',
    params: LspSyncDocumentParamsSchema,
    handler: (params, { runtime, signal }) => {
      const scopeKey = `${params.worktree ?? params.folderPath ?? ''}\0${params.documentUri}`
      return rpcDocumentSyncQueue.enqueue(scopeKey, async () => {
        const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: true })
        await syncWorkspaceCustomLspForRoot(runtime, scope.workspaceRoot, scope.repoId)
        return getRuntimeLspSupervisor(runtime).syncDocument({
          ...params,
          executionHostId: scope.executionHostId,
          workspaceBoundary: scope.workspaceRoot,
          signal
        })
      })
    }
  }),
  defineMethod({
    name: 'lsp.request',
    permission: 'workspace',
    params: LspRequestParamsSchema,
    handler: async (params, { runtime, signal }) => {
      assertAllowedRpcLspMethod(params.method)
      const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: true })
      await syncWorkspaceCustomLspForRoot(runtime, scope.workspaceRoot, scope.repoId)
      return getRuntimeLspSupervisor(runtime).request({
        ...params,
        executionHostId: scope.executionHostId,
        workspaceBoundary: scope.workspaceRoot,
        signal
      })
    }
  }),
  defineMethod({
    name: 'lsp.notify',
    permission: 'workspace',
    params: LspNotifyParamsSchema,
    handler: async (params, { runtime, signal }) => {
      assertAllowedRpcLspMethod(params.method)
      const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: true })
      await syncWorkspaceCustomLspForRoot(runtime, scope.workspaceRoot, scope.repoId)
      return getRuntimeLspSupervisor(runtime).notify({
        ...params,
        executionHostId: scope.executionHostId,
        workspaceBoundary: scope.workspaceRoot,
        signal
      })
    }
  }),
  defineMethod({
    name: 'lsp.applyWorkspaceEdit',
    permission: 'workspace',
    params: LspApplyWorkspaceEditParamsSchema,
    handler: async (params, { runtime }) => {
      const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: true })
      return getRuntimeLspSupervisor(runtime).applyWorkspaceEdit({
        ...params,
        ...(scope.workspaceRoot ? { worktree: scope.workspaceRoot } : {}),
        workspaceBoundary: scope.workspaceRoot ?? undefined,
        executionHostId: scope.executionHostId
      })
    }
  }),
  defineMethod({
    name: 'lsp.restartSession',
    permission: 'workspace',
    params: LspRestartSessionParamsSchema,
    handler: async (params, { runtime, signal }) => {
      const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: false })
      return getRuntimeLspSupervisor(runtime).restartSession({
        ...params,
        executionHostId: scope.executionHostId,
        workspaceBoundary: scope.workspaceRoot,
        signal
      })
    }
  }),
  defineMethod({
    name: 'lsp.statusList',
    permission: 'workspace',
    params: LspStatusListParamsSchema,
    handler: async (params, { runtime }) => {
      const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: false })
      return getRuntimeLspSupervisor(runtime).statusList({
        ...params,
        executionHostId: scope.executionHostId,
        workspaceBoundary: scope.workspaceRoot
      })
    }
  }),
  defineMethod({
    name: 'lsp.readExternalDefinition',
    permission: 'workspace',
    params: LspReadExternalDefinitionParamsSchema,
    handler: async (params, { runtime }) => {
      const scope = await resolveLspWorkspaceScope(runtime, params, { requireWorkspace: false })
      const supervisor = getRuntimeLspSupervisor(runtime)
      return readAllowedExternalDefinitionFile({
        filePath: params.filePath,
        allowanceToken: params.allowanceToken,
        executionHostId: scope.executionHostId,
        verifyAllowance: (args) => supervisor.verifyExternalDefinitionAllowance(args)
      })
    }
  }),
  defineStreamingMethod({
    name: 'lsp.events',
    permission: 'workspace',
    params: LspEventsSubscribeParamsSchema,
    handler: async (params, ctx, emit) => {
      if (ctx.signal?.aborted) {
        return
      }
      const scope = await resolveLspWorkspaceScope(ctx.runtime, params ?? {}, {
        requireWorkspace: false
      })
      if (ctx.signal?.aborted) {
        return
      }
      const supervisor = getRuntimeLspSupervisor(ctx.runtime)
      const seq = ++lspEventsSubscriptionSeq
      const frame = ctx.requestId ? `:${ctx.requestId}` : ''
      const subscriptionId = `lsp.events:${ctx.connectionId ?? 'inproc'}${frame}:${seq}`

      await new Promise<void>((resolve) => {
        let unsubscribe = (): void => {}
        const stream = bindStructuredAgentSessionStream(ctx, subscriptionId, () => {
          unsubscribe()
          resolve()
        })
        if (stream.isClosed()) {
          return
        }
        unsubscribe = supervisor.subscribeEvents(
          (event) => {
            if (!stream.isClosed()) {
              emit(event)
            }
          },
          {
            executionHostId: scope.executionHostId,
            ...(scope.workspaceRoot ? { workspaceRoot: scope.workspaceRoot } : {})
          }
        )
        if (stream.isClosed()) {
          unsubscribe()
          return
        }
        for (const snapshotEvent of supervisor.getReconnectSnapshotEvents({
          executionHostId: scope.executionHostId,
          ...(scope.workspaceRoot ? { workspaceRoot: scope.workspaceRoot } : {})
        })) {
          if (stream.isClosed()) {
            break
          }
          emit(snapshotEvent)
        }
      })
    }
  })
] as const
