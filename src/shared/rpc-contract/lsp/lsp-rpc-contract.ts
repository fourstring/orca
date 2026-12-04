import { z } from 'zod'
import { lazyZodSchema } from '../../schema/lazy-zod-schema'

// JSON-RPC 2.0 wire types

export type JsonRpcId = number | string

export type JsonRpcErrorObject = { code: number; message: string; data?: unknown }

export type JsonRpcRequestMessage = {
  jsonrpc: '2.0'
  id: JsonRpcId
  method: string
  params?: unknown
}

export type JsonRpcResponseMessage = {
  jsonrpc: '2.0'
  id: JsonRpcId | null
  result?: unknown
  error?: JsonRpcErrorObject
}

export type JsonRpcNotificationMessage = { jsonrpc: '2.0'; method: string; params?: unknown }

export type JsonRpcMessage =
  | JsonRpcRequestMessage
  | JsonRpcResponseMessage
  | JsonRpcNotificationMessage

// Core LSP geometry & edit types (UTF-16 offsets)

export const LspPositionSchema = lazyZodSchema(() =>
  z.object({ line: z.number().int().nonnegative(), character: z.number().int().nonnegative() })
)
export type LspPosition = z.infer<typeof LspPositionSchema>

export const LspRangeSchema = lazyZodSchema(() =>
  z.object({ start: LspPositionSchema, end: LspPositionSchema })
)
export type LspRange = z.infer<typeof LspRangeSchema>

export type LspLocation = { uri: string; range: LspRange }

export type LspLocationLink = {
  originSelectionRange?: LspRange
  targetUri: string
  targetRange: LspRange
  targetSelectionRange: LspRange
}

export const LspTextEditSchema = lazyZodSchema(() =>
  z.object({ range: LspRangeSchema, newText: z.string() })
)
export type LspTextEdit = z.infer<typeof LspTextEditSchema>

export const LspAnnotatedTextEditSchema = lazyZodSchema(() =>
  LspTextEditSchema.extend({ annotationId: z.string().min(1) })
)
export type LspAnnotatedTextEdit = z.infer<typeof LspAnnotatedTextEditSchema>

export const LspOptionalVersionedTextDocumentIdentifierSchema = lazyZodSchema(() =>
  z.object({ uri: z.string().min(1), version: z.number().int().nullable() })
)
export type LspOptionalVersionedTextDocumentIdentifier = z.infer<
  typeof LspOptionalVersionedTextDocumentIdentifierSchema
>

export const LspTextDocumentEditSchema = lazyZodSchema(() =>
  z.object({
    textDocument: LspOptionalVersionedTextDocumentIdentifierSchema,
    // Match annotated edits before plain edits so annotationId is not stripped.
    edits: z.array(z.union([LspAnnotatedTextEditSchema, LspTextEditSchema]))
  })
)
export type LspTextDocumentEdit = z.infer<typeof LspTextDocumentEditSchema>

const LspFileWriteOptionsSchema = lazyZodSchema(() =>
  z.object({ overwrite: z.boolean().optional(), ignoreIfExists: z.boolean().optional() })
)

export const LspCreateFileSchema = lazyZodSchema(() =>
  z.object({
    kind: z.literal('create'),
    uri: z.string().min(1),
    options: LspFileWriteOptionsSchema.optional(),
    annotationId: z.string().min(1).optional()
  })
)
export type LspCreateFile = z.infer<typeof LspCreateFileSchema>

export const LspRenameFileSchema = lazyZodSchema(() =>
  z.object({
    kind: z.literal('rename'),
    oldUri: z.string().min(1),
    newUri: z.string().min(1),
    options: LspFileWriteOptionsSchema.optional(),
    annotationId: z.string().min(1).optional()
  })
)
export type LspRenameFile = z.infer<typeof LspRenameFileSchema>

export const LspDeleteFileSchema = lazyZodSchema(() =>
  z.object({
    kind: z.literal('delete'),
    uri: z.string().min(1),
    options: z
      .object({ recursive: z.boolean().optional(), ignoreIfNotExists: z.boolean().optional() })
      .optional(),
    annotationId: z.string().min(1).optional()
  })
)
export type LspDeleteFile = z.infer<typeof LspDeleteFileSchema>

export const LspDocumentChangeSchema = lazyZodSchema(() =>
  z.union([
    LspTextDocumentEditSchema,
    LspCreateFileSchema,
    LspRenameFileSchema,
    LspDeleteFileSchema
  ])
)
export type LspDocumentChange = z.infer<typeof LspDocumentChangeSchema>

export const LspChangeAnnotationSchema = lazyZodSchema(() =>
  z.object({
    label: z.string(),
    needsConfirmation: z.boolean().optional(),
    description: z.string().optional()
  })
)
export type LspChangeAnnotation = z.infer<typeof LspChangeAnnotationSchema>

export const LspWorkspaceEditSchema = lazyZodSchema(() =>
  z.object({
    changes: z.record(z.string(), z.array(LspTextEditSchema)).optional(),
    documentChanges: z.array(LspDocumentChangeSchema).optional(),
    changeAnnotations: z.record(z.string(), LspChangeAnnotationSchema).optional()
  })
)
export type LspWorkspaceEdit = z.infer<typeof LspWorkspaceEditSchema>

export type LspDiagnosticSeverity = 1 | 2 | 3 | 4
export type LspDiagnosticTag = 1 | 2

export type LspDiagnosticRelatedInformation = { location: LspLocation; message: string }

export type LspDiagnostic = {
  range: LspRange
  severity?: LspDiagnosticSeverity
  code?: number | string
  codeDescription?: { href: string }
  source?: string
  message: string
  tags?: LspDiagnosticTag[]
  relatedInformation?: LspDiagnosticRelatedInformation[]
  data?: unknown
}

export const LspTextDocumentContentChangeEventSchema = lazyZodSchema(() =>
  z.union([
    // Match incremental changes first so range and rangeLength are preserved.
    z.object({
      range: LspRangeSchema,
      rangeLength: z.number().int().nonnegative().optional(),
      text: z.string()
    }),
    z.object({ text: z.string() })
  ])
)
export type LspTextDocumentContentChangeEvent = z.infer<
  typeof LspTextDocumentContentChangeEventSchema
>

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
  state: LspSessionLifecycleState
  projectRoot: string
  executionHostId: string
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
    text: z.string().optional(),
    contentChanges: z.array(LspTextDocumentContentChangeEventSchema).optional(),
    isShadowDocument: z.boolean().optional()
  })
)
export type LspSyncDocumentParams = z.infer<typeof LspSyncDocumentParamsSchema>
export type LspSyncDocumentResult = { syncedSessions: string[] }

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

export const LspEventsSubscribeParamsSchema = LspWorkspaceScopeSchema
export type LspEventsSubscribeParams = z.infer<typeof LspEventsSubscribeParamsSchema>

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
  | { type: 'logMessage'; sessionKey: string; serverId: string; level: number; message: string }
