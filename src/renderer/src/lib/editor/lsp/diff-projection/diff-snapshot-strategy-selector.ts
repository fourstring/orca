import type { LspDiffSnapshotStrategy } from '../../../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import { sessionMatchesLspDocument } from '../../../../runtime/lsp/lsp-session-state-store'
import { isSessionActiveForCapabilities } from '../monaco-bridge/lsp-capability-matcher'
import type { LspModelContext } from '../monaco-bridge/lsp-model-context-store'
import type { MonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'

const INTERACTIVE_SHADOW_METHODS = new Set([
  'textDocument/hover',
  'textDocument/definition',
  'textDocument/declaration',
  'textDocument/typeDefinition',
  'textDocument/implementation',
  'textDocument/references',
  'textDocument/documentHighlight',
  'textDocument/signatureHelp'
])

const FOCUS_GATED_SHADOW_METHODS = new Set(['textDocument/inlayHint', 'inlayHint/resolve'])

export function isInteractiveShadowMethodAllowed(
  method: string,
  isFocused: boolean,
  isShadowAlreadyOpen: boolean
): boolean {
  return (
    INTERACTIVE_SHADOW_METHODS.has(method) ||
    (FOCUS_GATED_SHADOW_METHODS.has(method) && (isFocused || isShadowAlreadyOpen))
  )
}

export function selectActiveDiffSnapshotStrategy(
  registry: MonacoLspCapabilityRegistry,
  baseContext: LspModelContext,
  hasHunkMapper: boolean
): LspDiffSnapshotStrategy {
  const sessions = registry.client
    .getSessionsForScope({
      route: baseContext.route,
      filePath: baseContext.filePath,
      languageId: baseContext.languageId
    })
    .filter(
      (session) =>
        isSessionActiveForCapabilities(session) &&
        sessionMatchesLspDocument(session, baseContext.languageId, baseContext.filePath)
    )
  if (sessions.length === 0) {
    return 'shadow-sibling'
  }
  if (sessions.every((session) => session.diffSnapshotStrategy === 'disabled')) {
    return 'disabled'
  }
  const prefersHunkMapped = sessions.some(
    (session) =>
      session.diffSnapshotStrategy === 'hunk-mapped' ||
      (session.diffSnapshotStrategy === undefined && session.serverId === 'rust-analyzer')
  )
  return prefersHunkMapped && hasHunkMapper ? 'hunk-mapped' : 'shadow-sibling'
}

export function buildSnapshotSessionScope(ctx: LspModelContext): {
  worktree?: string
  folderPath?: string
  filePath: string
  languageId: string
} {
  return {
    ...(ctx.worktree ? { worktree: ctx.worktree } : {}),
    ...(ctx.folderPath ? { folderPath: ctx.folderPath } : {}),
    filePath: ctx.filePath,
    languageId: ctx.languageId
  }
}
