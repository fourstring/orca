/** Runtime honors `savedVersion` on `lsp.syncDocument` (`syncKind: 'save'`) without rewinding newer edits or clearing dirty. */
export const LSP_STALE_SAVE_VERSION_RUNTIME_CAPABILITY = 'lsp.staleSaveVersion.v1' as const

export const LSP_RUNTIME_CAPABILITIES = [LSP_STALE_SAVE_VERSION_RUNTIME_CAPABILITY] as const
