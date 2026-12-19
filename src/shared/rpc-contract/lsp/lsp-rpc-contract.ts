import { z } from 'zod'
import type { LspDiffSnapshotStrategy } from '../../lsp/server-descriptors/lsp-server-descriptor'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'
import {
  LspAnnotatedTextEditSchema,
  LspChangeAnnotationSchema,
  LspCreateFileSchema,
  LspDeleteFileSchema,
  LspDocumentChangeSchema,
  LspOptionalVersionedTextDocumentIdentifierSchema,
  LspPositionSchema,
  LspRangeSchema,
  LspRenameFileSchema,
  LspTextDocumentContentChangeEventSchema,
  LspTextDocumentEditSchema,
  LspTextEditSchema,
  LspWorkspaceEditSchema,
  type JsonRpcErrorObject,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
  type JsonRpcResponseMessage,
  type LspAnnotatedTextEdit,
  type LspChangeAnnotation,
  type LspCreateFile,
  type LspDeleteFile,
  type LspDiagnostic,
  type LspDiagnosticRelatedInformation,
  type LspDiagnosticSeverity,
  type LspDiagnosticTag,
  type LspDocumentChange,
  type LspLocation,
  type LspLocationLink,
  type LspOptionalVersionedTextDocumentIdentifier,
  type LspPosition,
  type LspRange,
  type LspRenameFile,
  type LspTextDocumentContentChangeEvent,
  type LspTextDocumentEdit,
  type LspTextEdit,
  type LspWorkspaceEdit
} from './lsp-protocol-primitives'

export {
  LspAnnotatedTextEditSchema,
  LspChangeAnnotationSchema,
  LspCreateFileSchema,
  LspDeleteFileSchema,
  LspDocumentChangeSchema,
  LspOptionalVersionedTextDocumentIdentifierSchema,
  LspPositionSchema,
  LspRangeSchema,
  LspRenameFileSchema,
  LspTextDocumentContentChangeEventSchema,
  LspTextDocumentEditSchema,
  LspTextEditSchema,
  LspWorkspaceEditSchema,
  type JsonRpcErrorObject,
  type JsonRpcId,
  type JsonRpcMessage,
  type JsonRpcNotificationMessage,
  type JsonRpcRequestMessage,
  type JsonRpcResponseMessage,
  type LspAnnotatedTextEdit,
  type LspChangeAnnotation,
  type LspCreateFile,
  type LspDeleteFile,
  type LspDiagnostic,
  type LspDiagnosticRelatedInformation,
  type LspDiagnosticSeverity,
  type LspDiagnosticTag,
  type LspDocumentChange,
  type LspLocation,
  type LspLocationLink,
  type LspOptionalVersionedTextDocumentIdentifier,
  type LspPosition,
  type LspRange,
  type LspRenameFile,
  type LspTextDocumentContentChangeEvent,
  type LspTextDocumentEdit,
  type LspTextEdit,
  type LspWorkspaceEdit
}

// Session status & work-done progress types

export type LspSessionLifecycleState =
  | 'starting'
  | 'indexing'
  | 'ready'
  | 'degraded'
  | 'error'
  | 'stopped'

export type LspWorkDoneProgressPayload = {
  token: string | number
  kind: 'begin' | 'report' | 'end'
  title?: string
  message?: string
  percentage?: number
  cancellable?: boolean
}

export type LspSessionStatusSnapshot = {
  sessionKey: string
  serverId: string
  displayName: string
  languageIds: string[]
  fileExtensions?: string[]
  state: LspSessionLifecycleState
  projectRoot: string
  executionHostId: string
  diffSnapshotStrategy?: LspDiffSnapshotStrategy
  capabilities?: Record<string, unknown>
  dynamicCapabilities?: Record<string, unknown>
  activeToolchainLabel?: string
  activeToolchainPath?: string
  progress?: LspWorkDoneProgressPayload | null
  errorMessage?: string | null
  restartCount?: number
  trustedWorkspace: boolean
}

export type LspExternalDefinitionAllowance = {
  token: string
  executionHostId: string
  filePath: string
  serverId: string
  expiresAt: number
}

// RPC parameter schemas & results

const LspWorkspaceScopeSchema = lazyZodSchema(() =>
  z.object({ worktree: z.string().min(1).optional(), folderPath: z.string().min(1).optional() })
)

const LspDocumentScopeSchema = lazyZodSchema(() =>
  LspWorkspaceScopeSchema.extend({ filePath: z.string().min(1), languageId: z.string().min(1) })
)

export const LspEnsureSessionParamsSchema = LspDocumentScopeSchema
export type LspEnsureSessionParams = z.infer<typeof LspEnsureSessionParamsSchema>
export type LspEnsureSessionResult = { sessions: LspSessionStatusSnapshot[] }

export const LspSyncDocumentParamsSchema = lazyZodSchema(() =>
  LspDocumentScopeSchema.extend({
    documentUri: z.string().min(1),
    syncKind: z.enum(['open', 'change', 'save', 'close']),
    version: z.number().int().nonnegative().optional(),
    savedVersion: z.number().int().nonnegative().optional(),
    text: z.string().optional(),
    contentChanges: z.array(LspTextDocumentContentChangeEventSchema).optional(),
    isShadowDocument: z.boolean().optional(),
    clientInstanceId: z.string().min(1).max(128).optional()
  })
)
export type LspSyncDocumentParams = z.infer<typeof LspSyncDocumentParamsSchema>
export type LspSyncDocumentResult = { syncedSessions: string[] }

export const LspReleaseClientLeasesParamsSchema = lazyZodSchema(() =>
  z.object({
    clientInstanceId: z.string().min(1).max(128)
  })
)
export type LspReleaseClientLeasesParams = z.infer<typeof LspReleaseClientLeasesParamsSchema>
export type LspReleaseClientLeasesResult = { released: true }

export const LspRequestParamsSchema = lazyZodSchema(() =>
  LspDocumentScopeSchema.extend({
    documentUri: z.string().min(1).optional(),
    serverId: z.string().min(1).optional(),
    method: z.string().min(1),
    lspParams: z.unknown().optional(),
    timeoutMs: z.number().int().positive().optional(),
    isShadowDocument: z.boolean().optional()
  })
)
export type LspRequestParams = z.infer<typeof LspRequestParamsSchema>
export type LspRequestResponseItem = {
  serverId: string
  sessionKey: string
  result: unknown
  error?: JsonRpcErrorObject
  externalDefinitions?: LspExternalDefinitionAllowance[]
}
export type LspRequestResult = { responses: LspRequestResponseItem[] }

export const LspNotifyParamsSchema = lazyZodSchema(() =>
  LspDocumentScopeSchema.extend({
    documentUri: z.string().min(1).optional(),
    serverId: z.string().min(1).optional(),
    method: z.string().min(1),
    lspParams: z.unknown().optional()
  })
)
export type LspNotifyParams = z.infer<typeof LspNotifyParamsSchema>
export type LspNotifyResult = { deliveredSessions: string[] }

export const LspWorkspaceEditPreconditionSchema = lazyZodSchema(() =>
  z.object({
    filePath: z.string().min(1),
    expectedSha256: z.string().nullable().optional(),
    expectedMtimeMs: z.number().nullable().optional()
  })
)
export type LspWorkspaceEditPrecondition = z.infer<typeof LspWorkspaceEditPreconditionSchema>

export const LspApplyWorkspaceEditParamsSchema = lazyZodSchema(() =>
  LspWorkspaceScopeSchema.extend({
    edit: LspWorkspaceEditSchema,
    openBufferPaths: z.array(z.string().min(1)).optional(),
    preconditions: z.array(LspWorkspaceEditPreconditionSchema).optional()
  })
)
export type LspApplyWorkspaceEditParams = z.infer<typeof LspApplyWorkspaceEditParamsSchema>

export type LspRenamedPathEntry = { fromPath: string; toPath: string }
export type LspApplyWorkspaceEditResult = {
  applied: boolean
  modifiedDiskPaths: string[]
  createdPaths: string[]
  deletedPaths: string[]
  renamedPaths: LspRenamedPathEntry[]
  conflictReason?: string
}

export const LspRestartSessionParamsSchema = lazyZodSchema(() =>
  LspWorkspaceScopeSchema.extend({
    sessionKey: z.string().min(1).optional(),
    serverId: z.string().min(1).optional()
  })
)
export type LspRestartSessionParams = z.infer<typeof LspRestartSessionParamsSchema>
export type LspRestartSessionResult = { restartedSessions: LspSessionStatusSnapshot[] }

export const LspStatusListParamsSchema = lazyZodSchema(() =>
  LspWorkspaceScopeSchema.extend({ filePath: z.string().min(1).optional() })
)
export type LspStatusListParams = z.infer<typeof LspStatusListParamsSchema>
export type LspStatusListResult = { sessions: LspSessionStatusSnapshot[] }

export const LspReadExternalDefinitionParamsSchema = lazyZodSchema(() =>
  LspWorkspaceScopeSchema.extend({
    filePath: z.string().min(1),
    allowanceToken: z.string().min(1)
  })
)
export type LspReadExternalDefinitionParams = z.infer<typeof LspReadExternalDefinitionParamsSchema>
export type LspReadExternalDefinitionResult = {
  filePath: string
  content: string
  isBinary: boolean
  readOnly: true
}

export const LspEventsSubscribeParamsSchema = LspWorkspaceScopeSchema
export type LspEventsSubscribeParams = z.infer<typeof LspEventsSubscribeParamsSchema>

export type LspRefreshTarget = 'semanticTokens' | 'inlayHint' | 'codeLens' | 'diagnostic'

export type LspServerPushEvent =
  | {
      type: 'diagnostics'
      sessionKey: string
      serverId: string
      filePath: string
      documentUri: string
      version?: number
      diagnostics: LspDiagnostic[]
      isShadowDocument?: boolean
    }
  | { type: 'sessionStatus'; session: LspSessionStatusSnapshot }
  | {
      type: 'progress'
      sessionKey: string
      serverId: string
      progress: LspWorkDoneProgressPayload
    }
  | {
      type: 'capabilitiesChanged'
      sessionKey: string
      serverId: string
      dynamicCapabilities: Record<string, unknown>
    }
  | {
      type: 'refresh'
      sessionKey: string
      serverId: string
      target: LspRefreshTarget
    }
  | { type: 'logMessage'; sessionKey: string; serverId: string; level: number; message: string }
