/** Runtime honors `savedVersion` on `lsp.syncDocument` (`syncKind: 'save'`) without rewinding newer edits or clearing dirty. */
export const LSP_STALE_SAVE_VERSION_RUNTIME_CAPABILITY = 'lsp.staleSaveVersion.v1' as const
/** Runtime supports non-blocking per-server `lsp.syncDocument` receipts and `syncKind: 'await'` content-verified lease confirmations. */
export const LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY =
  'lsp.perServerDocumentSync.v1' as const

export const LSP_RUNTIME_CAPABILITIES = [
  LSP_STALE_SAVE_VERSION_RUNTIME_CAPABILITY,
  LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY
] as const
