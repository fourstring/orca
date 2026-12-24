import type * as Monaco from 'monaco-editor'
import type { LspDiffSnapshotStrategy } from '../../../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import { normalizeLspUriForMatch } from '../../../../../../shared/lsp/uri-mapping/lsp-document-uri-codec'
import type { LspSessionStatusSnapshot } from '../../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { sessionMatchesLspDocument } from '../../../../runtime/lsp/lsp-session-state-store'
import {
  buildLanguageCapabilityProfile,
  isSessionActiveForCapabilities
} from '../monaco-bridge/lsp-capability-matcher'
import type { LspModelContext } from '../monaco-bridge/lsp-model-context-store'
import type { MonacoLspCapabilityRegistry } from '../monaco-bridge/monaco-lsp-capability-registry'
import type { DiffHunkPositionMapper } from './diff-hunk-position-mapper'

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

const SEMANTIC_TOKEN_SHADOW_METHODS = new Set([
  'textDocument/semanticTokens/full',
  'textDocument/semanticTokens/full/delta',
  'textDocument/semanticTokens/range'
])

export function isInteractiveShadowMethodAllowed(
  method: string,
  isFocused: boolean,
  isShadowAlreadyOpen: boolean,
  allowSemanticTokens = false
): boolean {
  return (
    INTERACTIVE_SHADOW_METHODS.has(method) ||
    (FOCUS_GATED_SHADOW_METHODS.has(method) && (isFocused || isShadowAlreadyOpen)) ||
    (SEMANTIC_TOKEN_SHADOW_METHODS.has(method) && allowSemanticTokens)
  )
}

function getActiveDiffSnapshotSessions(
  registry: MonacoLspCapabilityRegistry,
  baseContext: LspModelContext
): LspSessionStatusSnapshot[] {
  return registry.client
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
}

export function hasActiveSemanticTokensSupport(
  registry: MonacoLspCapabilityRegistry,
  baseContext: LspModelContext
): boolean {
  const sessions = getActiveDiffSnapshotSessions(registry, baseContext)
  if (sessions.length === 0) {
    return false
  }
  const profile = buildLanguageCapabilityProfile(
    sessions,
    baseContext.languageId,
    baseContext.filePath
  )
  return profile.semanticTokens.full || profile.semanticTokens.range
}

export function selectActiveDiffSnapshotStrategy(
  registry: MonacoLspCapabilityRegistry,
  baseContext: LspModelContext,
  hasHunkMapper: boolean
): LspDiffSnapshotStrategy {
  const sessions = getActiveDiffSnapshotSessions(registry, baseContext)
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

export function resolveDiffSnapshotModelContext(params: {
  registry: MonacoLspCapabilityRegistry
  model: Monaco.editor.ITextModel
  modelUri: string
  monacoLanguageId: string
  baseContext: LspModelContext
  sessionContext: LspModelContext
  liveWorkspaceContext?: LspModelContext | null
  shadowFilePath: string
  shadowUri: string
  denyPlaceholder: LspModelContext
  hunkMapper?: DiffHunkPositionMapper | null
  isLiveTargetSynced?: () => boolean
  isFocused: () => boolean
  isShadowOpen: () => boolean
  semanticTokensAllowed: boolean
  ensureShadowOpened: () => boolean
}): LspModelContext {
  const {
    registry,
    model,
    modelUri,
    monacoLanguageId,
    baseContext,
    sessionContext,
    shadowFilePath,
    shadowUri,
    denyPlaceholder,
    hunkMapper,
    isFocused,
    isShadowOpen,
    ensureShadowOpened
  } = params
  const strategy = selectActiveDiffSnapshotStrategy(registry, sessionContext, Boolean(hunkMapper))
  if (strategy === 'disabled') {
    return { ...denyPlaceholder, monacoLanguageId }
  }
  const sameTarget = (lspUri: string, expected: string): Monaco.Uri | null =>
    normalizeLspUriForMatch(lspUri) === normalizeLspUriForMatch(expected) ? model.uri : null
  const semanticAllowed =
    params.semanticTokensAllowed && hasActiveSemanticTokensSupport(registry, sessionContext)
  if (strategy === 'hunk-mapped' && hunkMapper) {
    const liveTarget = params.liveWorkspaceContext ?? baseContext
    const isTargetSynced = (): boolean =>
      params.isLiveTargetSynced ? params.isLiveTargetSynced() : true
    const admitsMethod = (method: string): boolean =>
      isTargetSynced() &&
      hunkMapper.hasMapping() &&
      isInteractiveShadowMethodAllowed(method, isFocused(), false, semanticAllowed)
    return {
      ...liveTarget,
      modelUri,
      monacoLanguageId,
      isShadowDocument: true,
      canServeMethod: admitsMethod,
      mapPositionToLsp: (pos) => (isTargetSynced() ? hunkMapper.mapPositionToLsp(pos) : null),
      mapRangeToLsp: (range) => (isTargetSynced() ? hunkMapper.mapRangeToLsp(range) : null),
      mapRangeFromLsp: (range) => (isTargetSynced() ? hunkMapper.mapRangeFromLsp(range) : null),
      resolveTargetUri: (lspUri) => sameTarget(lspUri, liveTarget.documentUri),
      beforeDispatchRequest: (method) => admitsMethod(method)
    }
  }
  const admitsShadowMethod = (method: string): boolean =>
    isInteractiveShadowMethodAllowed(method, isFocused(), isShadowOpen(), semanticAllowed)
  return {
    ...baseContext,
    modelUri,
    filePath: shadowFilePath,
    documentUri: shadowUri,
    monacoLanguageId,
    isShadowDocument: true,
    opensDocumentOnDemand: true,
    canServeMethod: admitsShadowMethod,
    resolveTargetUri: (lspUri) => sameTarget(lspUri, shadowUri),
    beforeDispatchRequest: (method, token) =>
      admitsShadowMethod(method) && !token.isCancellationRequested ? ensureShadowOpened() : false
  }
}
