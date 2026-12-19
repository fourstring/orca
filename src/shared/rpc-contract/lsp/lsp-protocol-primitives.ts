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
