import { detectLanguage } from '../../../../../shared/editor-language/editor-language-detect'
import type { MarkdownDefaultViewMode } from '../../../../../shared/editor/markdown/markdown-default-view-mode'
import { getDiskBaselineSignature } from '../../../../../shared/file-write/disk-baseline-signature'
import {
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../../../shared/window-ownership/window-claim-types'
import type {
  TabViewStateKind,
  TabViewStateMode
} from '../../../../../shared/window-ownership/tab-view-state-handoff'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import { getOpenFileExecutionHostId } from '@/lib/workspace/ownership/unified-tab-host-ownership'
import { editorPlacementIndex } from '@/store/slices/editor/tabs/workspace-editor-files'
import type { MarkdownViewMode, OpenFile } from '@/store/slices/editor/types/open-file'
import type { AppState } from '@/store/types'
import { getDiffViewerModelKey } from '../diff/monaco-view/diff-monaco-model-disposal'
import {
  buildDiffViewStyleRefForFile,
  isCombinedDiffFile,
  type DiffViewStyleKind
} from '../diff/view-preferences/diff-view-style'
import {
  getDefaultMarkdownViewMode,
  getEditorViewLanguage
} from '../view-mode/markdown-preview-controls'

const NON_TARGET_EXTENSIONS = new Set([
  '.pdf',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.bmp',
  '.ico',
  '.avif',
  '.heic',
  '.heif',
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
  '.mp3',
  '.wav',
  '.ogg',
  '.flac',
  '.m4a',
  '.zip',
  '.tar',
  '.gz',
  '.7z',
  '.exe',
  '.dll',
  '.wasm',
  '.woff',
  '.woff2',
  '.ttf',
  '.otf'
])

function fileExtensionLower(filePath: string): string {
  const lastDot = filePath.lastIndexOf('.')
  const lastSep = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'))
  return lastDot > lastSep ? filePath.slice(lastDot).toLowerCase() : ''
}

export function isNonTargetHandoffFile(file: OpenFile): boolean {
  if (
    file.mode === 'git-graph' ||
    file.mode === 'pull-request' ||
    file.mode === 'check-details' ||
    file.mode === 'conflict-review'
  ) {
    return true
  }
  if (
    file.conflict?.kind === 'conflict-placeholder' ||
    file.liveTail === true ||
    Boolean(file.lspExternalDefinitionToken)
  ) {
    return true
  }
  if (file.mode === 'edit' && NON_TARGET_EXTENSIONS.has(fileExtensionLower(file.filePath))) {
    return true
  }
  return false
}

export function resolveViewerLanguageForHandoff(file: OpenFile): string {
  const resolved =
    file.mode === 'diff' ? detectLanguage(file.relativePath) : detectLanguage(file.filePath)
  const rawReadOnly = file.mode === 'edit' && file.readOnly === true
  return rawReadOnly ? 'plaintext' : getEditorViewLanguage(file.filePath, resolved)
}

export function resolveTabDisplayForFile(
  state: Pick<AppState, 'unifiedTabsByWorktree'>,
  file: OpenFile,
  viewStateScopeId: string | null | undefined,
  explicitTab?: Pick<Tab, 'worktreeId' | 'executionHostId'> | null
): WorkspaceIdentity {
  const hostFallback = getOpenFileExecutionHostId(file)
  if (explicitTab) {
    return workspaceIdentityOf(explicitTab.executionHostId ?? hostFallback, explicitTab.worktreeId)
  }
  const tabId = viewStateScopeId ?? file.id
  const ownTabs = state.unifiedTabsByWorktree[file.worktreeId]
  const ownMatch = ownTabs?.find(
    (tab) =>
      tab.id === tabId &&
      tab.entityId === file.id &&
      (tab.executionHostId === undefined || tab.executionHostId === hostFallback)
  )
  if (ownMatch) {
    return workspaceIdentityOf(ownMatch.executionHostId ?? hostFallback, ownMatch.worktreeId)
  }
  const placed = editorPlacementIndex(state.unifiedTabsByWorktree).tabById.get(tabId)
  if (placed && placed.entityId === file.id) {
    return workspaceIdentityOf(placed.executionHostId ?? hostFallback, placed.worktreeId)
  }
  return workspaceIdentityOf(hostFallback, file.worktreeId)
}

/** Canonical content identity derived strictly from OpenFile so target validates before applying mode. */
export function buildTabViewContentKey(file: OpenFile): string | null {
  if (isNonTargetHandoffFile(file)) {
    return null
  }
  const ownerHost = getOpenFileExecutionHostId(file)
  const sshTargetId = file.externalSshTargetId?.trim() || null
  if (file.mode === 'diff') {
    const kind: DiffViewStyleKind = isCombinedDiffFile(file) ? 'combined-diff' : 'single-diff'
    return buildDiffViewStyleRefForFile(file, file.id, { kind })?.contentKey ?? null
  }
  if (file.mode === 'markdown-preview') {
    return JSON.stringify(['markdown-preview', ownerHost, sshTargetId, file.filePath])
  }
  if (file.mode === 'edit') {
    return JSON.stringify(['edit', ownerHost, sshTargetId, file.filePath])
  }
  return null
}

export function resolveDiffStyleKindForHandoff(
  file: OpenFile,
  _modeHint?: TabViewStateMode
): DiffViewStyleKind | null {
  if (file.mode === 'diff') {
    return isCombinedDiffFile(file) ? 'combined-diff' : 'single-diff'
  }
  if (file.mode === 'edit') {
    return 'changes'
  }
  return null
}

export function resolveEffectiveMarkdownModeForHandoff(
  file: OpenFile,
  storedMode: MarkdownViewMode | undefined,
  defaultMode: MarkdownDefaultViewMode | undefined
): MarkdownViewMode {
  const language = resolveViewerLanguageForHandoff(file)
  if (storedMode) {
    return storedMode
  }
  return getDefaultMarkdownViewMode(
    { language, mode: file.mode, diffSource: file.diffSource },
    defaultMode
  )
}

export function resolveTabViewKindForHandoff(
  file: OpenFile,
  effectiveEditorMode: 'edit' | 'changes' | undefined,
  effectiveMarkdownMode: MarkdownViewMode
): { readonly kind: TabViewStateKind; readonly mode: TabViewStateMode } | null {
  if (isNonTargetHandoffFile(file)) {
    return null
  }
  const viewerLanguage = resolveViewerLanguageForHandoff(file)
  if (file.mode === 'diff') {
    if (isCombinedDiffFile(file)) {
      return { kind: 'combined-diff', mode: 'combined-diff' }
    }
    if (viewerLanguage === 'markdown' && effectiveMarkdownMode === 'preview') {
      return { kind: 'markdown-preview', mode: 'markdown-preview' }
    }
    return { kind: 'diff', mode: 'diff' }
  }
  if (file.mode === 'markdown-preview') {
    return { kind: 'markdown-preview', mode: 'markdown-preview' }
  }
  if (effectiveEditorMode === 'changes') {
    return { kind: 'changes', mode: 'changes' }
  }
  if (viewerLanguage === 'markdown') {
    if (effectiveMarkdownMode === 'rich') {
      return { kind: 'markdown-rich', mode: 'markdown-rich' }
    }
    if (effectiveMarkdownMode === 'preview') {
      return { kind: 'markdown-preview', mode: 'markdown-preview' }
    }
    return { kind: 'code', mode: 'markdown-source' }
  }
  if (
    (viewerLanguage === 'svg' ||
      viewerLanguage === 'mermaid' ||
      viewerLanguage === 'csv' ||
      viewerLanguage === 'tsv' ||
      viewerLanguage === 'notebook') &&
    effectiveMarkdownMode === 'rich'
  ) {
    return null
  }
  return { kind: 'code', mode: 'edit' }
}

export function resolveTabViewCacheKeys(
  file: Pick<OpenFile, 'id' | 'filePath' | 'mode'>,
  viewStateScopeId: string
): {
  readonly editorViewStateKey: string
  readonly diffViewStateKey: string
  readonly markdownPreviewScrollKey: string
  readonly markdownRichScrollKey: string
} {
  const editorViewStateKey =
    viewStateScopeId === file.id ? file.id : `${file.filePath}::${viewStateScopeId}`
  const diffViewStateKey = getDiffViewerModelKey(file.id, viewStateScopeId)
  const markdownPreviewScrollKey =
    file.mode === 'markdown-preview'
      ? viewStateScopeId === file.id
        ? `${file.id}:preview`
        : `${file.id}::${viewStateScopeId}:preview`
      : file.mode === 'diff'
        ? `${diffViewStateKey}:preview`
        : `${editorViewStateKey}:preview`
  const markdownRichScrollKey = `${editorViewStateKey}:rich`
  return {
    editorViewStateKey,
    diffViewStateKey,
    markdownPreviewScrollKey,
    markdownRichScrollKey
  }
}

export function computeMarkdownContentVersion(content: string | undefined): string | undefined {
  return content !== undefined ? getDiskBaselineSignature(content) : undefined
}
