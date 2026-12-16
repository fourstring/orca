import type { editor as monacoEditor } from 'monaco-editor'
import type {
  InlineChatDirtyBufferPayload,
  InlineChatLineRange,
  InlineChatViewTarget
} from '../../../../../shared/inline-chat/inline-chat-types'
import { flushPendingEditorBuffer } from '@/components/editor/save/flush/editor-pending-flush'
import { buildInlineChatDirtyBufferPayload } from '@/components/inline-chat/inline-chat-buffer-projection'
import { useAppStore } from '@/store/index'
import {
  doesInlineChatDisplayedContentMatchSource,
  hasBareCarriageReturn,
  normalizeInlineChatContent,
  stripLeadingUtf8Bom
} from '../../../../../shared/inline-chat/inline-chat-path-validation'
import {
  findInlineChatSource,
  inlineChatSourceKey,
  isCurrentInlineChatSection
} from '@/store/slices/inline-chat/inline-chat-draft-source'
import { getRuntimeEnvironmentRevision } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { resolveInlineChatRpcTarget } from '@/runtime/inline-chat/inline-chat-rpc-target'
import { publishedIndexOid } from '../loading/editor-panel-content-types'
import {
  normalizeInlineChatFileKeyPath,
  sameSectionOwner
} from '@/store/slices/inline-chat/inline-chat-store-keys'
import type { AppState } from '@/store/types'
import {
  EMPTY_EDITOR_BUFFER_VIEW_INDEX,
  type EditorBufferViewIndex
} from '@/store/slices/editor/buffers/editor-buffer-views'
import type { InlineChatSurfaceKind } from '@/store/slices/inline-chat/inline-chat-store-types'
import {
  resolveInlineChatSelectionEligibility,
  type ResolvedInlineChatSelectionEligibility
} from './inline-chat-selection-eligibility'

export type BuildInlineChatDirtyBufferResult =
  | { readonly ok: true; readonly dirtyBuffer: InlineChatDirtyBufferPayload | undefined }
  | { readonly ok: false }

export async function digestInlineChatContent(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(normalizeInlineChatContent(text))
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes)
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function resolveInlineChatContentProof(
  digest: Promise<string | null> | undefined,
  hostId: ResolvedInlineChatSelectionEligibility['hostId'],
  message: string
) {
  if (!digest) {
    return {}
  }
  const expectedContentSha256 = await digest
  const capability = useAppStore.getState().inlineChatCapabilitiesByHost[hostId]
  if (
    !expectedContentSha256 ||
    capability?.supported === false ||
    !(capability?.supportsContentProof ?? hostId === 'local')
  ) {
    throw new Error(message)
  }
  return { expectedContentSha256 }
}

type IndexSelection = Pick<
  ResolvedInlineChatSelectionEligibility,
  | 'hostId'
  | 'worktree'
  | 'worktreeId'
  | 'fileId'
  | 'filePath'
  | 'viewTarget'
  | 'section'
  | 'surfaceKind'
  | 'isDiffOriginalSide'
>

export function verifiedIndexSelectionOid(
  state: AppState,
  owner: IndexSelection,
  viewStateId: string | null | undefined
): string | null {
  const {
    hostId,
    worktreeId,
    fileId,
    filePath,
    section,
    surfaceKind,
    viewTarget,
    isDiffOriginalSide
  } = owner
  const file = state.openFiles.find(
    (entry) => entry.id === fileId && entry.worktreeId === worktreeId
  )
  const target = resolveInlineChatRpcTarget(hostId)
  const capabilities = state.inlineChatCapabilitiesByHost[hostId]
  const path = section ? section.path : file?.relativePath
  if (
    !file ||
    !path ||
    !target ||
    !viewStateId ||
    viewTarget.kind !== 'index' ||
    capabilities?.supported === false ||
    !(capabilities?.supportsIndexProof ?? target.kind === 'local') ||
    normalizeInlineChatFileKeyPath(filePath) !== normalizeInlineChatFileKeyPath(path) ||
    surfaceKind !== (isDiffOriginalSide ? 'monaco-diff-original' : 'monaco-diff-modified') ||
    Boolean(section) !== Boolean(file.diffSource?.startsWith('combined-')) ||
    (section && section.viewStateId !== viewStateId) ||
    !isCurrentInlineChatSection(state, owner)
  ) {
    return null
  }
  const current = resolveInlineChatSelectionEligibility({
    state,
    worktreeId,
    relativePath: filePath,
    side: isDiffOriginalSide ? 'original' : 'modified',
    context: { fileId, surfaceKind, viewTarget: section ? viewTarget : undefined }
  })
  if (
    !current ||
    current.hostId !== hostId ||
    current.worktree !== owner.worktree ||
    current.viewTarget.kind !== 'index' ||
    current.viewTarget.headSha !== viewTarget.headSha
  ) {
    return null
  }
  const revision =
    target.kind === 'environment' ? getRuntimeEnvironmentRevision(target.environmentId) : undefined
  if (target.kind === 'environment' && revision === undefined) {
    return null
  }
  const source = findInlineChatSource(
    inlineChatSourceKey(owner),
    file.filePath,
    viewStateId,
    revision,
    section
  )
  const oid = source?.section?.indexOid ?? source?.indexOid
  return source?.baselineKey &&
    source.surfaceKind === surfaceKind &&
    sameSectionOwner(section, source.section) &&
    oid &&
    oid === publishedIndexOid(state, file, path)
    ? oid
    : null
}

export function isCurrentSectionSelection(eligible: ResolvedInlineChatSelectionEligibility) {
  const { section, viewTarget, hostId, openFile, liveText } = eligible
  if (!section || viewTarget.kind === 'commit') {
    return true
  }
  const state = useAppStore.getState()
  if (viewTarget.kind === 'index') {
    return verifiedIndexSelectionOid(state, eligible, section.viewStateId) !== null
  }
  if (!openFile || !isCurrentInlineChatSection(state, eligible)) {
    return false
  }
  const target = resolveInlineChatRpcTarget(hostId)
  const revision =
    target?.kind === 'environment' ? getRuntimeEnvironmentRevision(target.environmentId) : undefined
  const source = findInlineChatSource(
    inlineChatSourceKey(eligible),
    openFile.filePath,
    section.viewStateId,
    revision,
    section
  )
  return !!source?.baselineKey && liveText === source.liveText
}

export type InlineChatOfferOwnerSnapshot = {
  readonly section?: ResolvedInlineChatSelectionEligibility['section']
  readonly hostId: ResolvedInlineChatSelectionEligibility['hostId']
  readonly worktree: string
  readonly fileId: string | null
  readonly filePath: string
  readonly surfaceKind: InlineChatSurfaceKind
  readonly viewTargetKey: string
}

export function serializeInlineChatSelectionViewTargetKey(
  viewTarget: InlineChatViewTarget
): string {
  switch (viewTarget.kind) {
    case 'folder':
      return 'folder'
    case 'commit':
      return `commit:${viewTarget.commitSha}`
    case 'index':
      return `index:${viewTarget.headSha ?? ''}`
    case 'working-tree':
      return `working-tree:${viewTarget.headSha ?? ''}`
  }
}

export function doesInlineChatOwnerMatchSnapshot(
  eligible: ResolvedInlineChatSelectionEligibility,
  snapshot: InlineChatOfferOwnerSnapshot
): boolean {
  return (
    eligible.hostId === snapshot.hostId &&
    sameSectionOwner(eligible.section, snapshot.section) &&
    eligible.worktree === snapshot.worktree &&
    eligible.fileId === snapshot.fileId &&
    eligible.filePath === snapshot.filePath &&
    eligible.surfaceKind === snapshot.surfaceKind &&
    serializeInlineChatSelectionViewTargetKey(eligible.viewTarget) === snapshot.viewTargetKey
  )
}

export function buildInlineChatDirtyBufferSafely(input: {
  readonly viewTarget: InlineChatViewTarget
  readonly isDiffOriginalSide: boolean
  readonly isDirty?: boolean
  readonly baselineText: string | null | undefined
  readonly liveText: string | null | undefined
  readonly range: InlineChatLineRange
}): BuildInlineChatDirtyBufferResult {
  if (
    input.isDiffOriginalSide ||
    (input.viewTarget.kind !== 'working-tree' && input.viewTarget.kind !== 'folder')
  ) {
    return { ok: true, dirtyBuffer: undefined }
  }
  if (input.liveText === null || input.liveText === undefined) {
    return input.isDirty === true ? { ok: false } : { ok: true, dirtyBuffer: undefined }
  }
  try {
    return {
      ok: true,
      dirtyBuffer: buildInlineChatDirtyBufferPayload({
        baselineText: input.baselineText,
        liveText: input.liveText,
        range: input.range
      })
    }
  } catch {
    return { ok: false }
  }
}

export function flushInlineChatDirtySourceIfRegistered(fileId: string | null): void {
  if (!fileId) {
    return
  }
  const state = useAppStore.getState()
  const viewIndex: EditorBufferViewIndex =
    state.editorBufferIdOf && state.editorBufferViews
      ? { editorBufferIdOf: state.editorBufferIdOf, editorBufferViews: state.editorBufferViews }
      : EMPTY_EDITOR_BUFFER_VIEW_INDEX
  flushPendingEditorBuffer(viewIndex, fileId)
}

type ReadableMonacoModel = Pick<monacoEditor.ITextModel, 'getValue'> | null | undefined

export const readMonacoModelValue = (model: ReadableMonacoModel): string | undefined =>
  model && typeof model.getValue === 'function' ? model.getValue() : undefined

export const readMonacoModelValueWithBom = (model: ReadableMonacoModel): string | undefined =>
  model && typeof model.getValue === 'function' ? model.getValue(undefined, true) : undefined

export function isInlineChatBufferCompatibleWithSource(
  expectedBufferText: string | undefined,
  eligible: Pick<
    ResolvedInlineChatSelectionEligibility,
    'isDiffOriginalSide' | 'viewTarget' | 'isDirty' | 'baselineText' | 'liveText'
  > & { readonly surfaceKind?: InlineChatSurfaceKind },
  requireProvenLiveDraft = false,
  liveText = eligible.liveText
): boolean {
  const dirty = requireProvenLiveDraft || eligible.isDirty
  const writable =
    !eligible.isDiffOriginalSide &&
    (eligible.viewTarget.kind === 'working-tree' || eligible.viewTarget.kind === 'folder')
  if (
    (expectedBufferText !== undefined && hasBareCarriageReturn(expectedBufferText)) ||
    (typeof liveText === 'string' && hasBareCarriageReturn(liveText))
  ) {
    return false
  }
  if (requireProvenLiveDraft) {
    return typeof liveText === 'string' && expectedBufferText === liveText
  }
  const base = eligible.baselineText
  const keepBom =
    eligible.surfaceKind === 'markdown-preview' || eligible.surfaceKind === 'rich-markdown'
  const norm = (source: string) => (keepBom ? source : stripLeadingUtf8Bom(source))
  if (
    !dirty &&
    typeof base === 'string' &&
    (hasBareCarriageReturn(base) ||
      (expectedBufferText !== undefined &&
        !doesInlineChatDisplayedContentMatchSource(expectedBufferText, norm(base))))
  ) {
    return false
  }
  if (writable && expectedBufferText !== undefined && typeof liveText === 'string') {
    return dirty
      ? liveText === expectedBufferText
      : doesInlineChatDisplayedContentMatchSource(expectedBufferText, norm(liveText))
  }
  return true
}

export { doesInlineChatSelectionMatchBufferText } from '../../../../../shared/inline-chat/inline-chat-path-validation'
