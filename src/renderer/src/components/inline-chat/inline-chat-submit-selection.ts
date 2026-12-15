import type { AgentSessionAttachmentPathUploadResult } from '../../../../shared/agent-session/agent-session-attachments'
import {
  doesInlineChatSelectionMatchBufferText,
  doesInlineChatSelectionMatchLines
} from '../../../../shared/inline-chat/inline-chat-path-validation'
import { formatNativeChatFileReference } from '../../../../shared/native-chat/input/composer/agent-image-paste'
import { isAgentInlineImagePath } from '../../../../shared/native-chat/input/composer/agent-inline-image-types'
import { resolveInlineChatSelectionEligibility } from '@/components/editor/agent-selection/inline-chat-selection-eligibility'
import { deriveCombinedSectionTarget } from '@/components/editor/agent-selection/inline-chat-view-target-derivation'
import { publishedIndexOid } from '@/components/editor/loading/editor-panel-content-types'
import { flushInlineChatDirtySourceIfRegistered } from '@/components/editor/agent-selection/inline-chat-selection-verification'
import {
  prepareNativeChatSessionAttachmentUpload,
  uploadNativeChatSessionAttachmentPaths
} from '@/components/native-chat/attachments/uploads/native-chat-session-attachment-upload'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { requireInlineChatRpcTarget } from '@/runtime/inline-chat/inline-chat-rpc-target'
import { getRuntimeEnvironmentRevision } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { useAppStore } from '@/store'
import {
  inlineChatDraftOwner,
  isCurrentInlineChatSection,
  readInlineChatDraftSource,
  type InlineChatDraftSource
} from '@/store/slices/inline-chat/inline-chat-draft-source'
import { normalizeInlineChatFileKeyPath } from '@/store/slices/inline-chat/inline-chat-store-keys'
import {
  areFloatingWindowsEqual,
  areInlineChatViewTargetsEqual
} from '@/store/slices/inline-chat/inline-chat-state-equality'
import type {
  InlineChatFloatingDraftWindowState,
  InlineChatFloatingThreadWindowState
} from '@/store/slices/inline-chat/inline-chat-store-types'
import { isInlineChatCurrent } from './inline-chat-floating-owner'

type DraftSelection = Pick<
  InlineChatFloatingDraftWindowState,
  'range' | 'selectedRawText' | 'dirtyBuffer' | 'indexBaselineKey' | 'viewTarget'
>

export function matchesInlineChatDraftSource(
  { range, selectedRawText, dirtyBuffer, indexBaselineKey, viewTarget }: DraftSelection,
  source: InlineChatDraftSource | undefined,
  live?: { isDirty: boolean; liveText?: string },
  diskSignature?: string
) {
  if (!range) {
    return false
  }
  if (viewTarget.kind === 'commit') {
    return true
  }
  if (viewTarget.kind === 'index') {
    return Boolean(indexBaselineKey && source?.baselineKey === indexBaselineKey)
  }
  if (
    dirtyBuffer &&
    source?.section &&
    (!source.baselineKey ||
      source.liveText === undefined ||
      (dirtyBuffer.kind === 'full'
        ? source.liveText !== dirtyBuffer.content
        : !doesInlineChatSelectionMatchBufferText(source.liveText, range, selectedRawText)))
  ) {
    return false
  }
  if (dirtyBuffer?.kind === 'full') {
    return doesInlineChatSelectionMatchBufferText(dirtyBuffer.content, range, selectedRawText)
  }
  if (dirtyBuffer?.kind === 'hunks') {
    const span = range.endLine - range.startLine + 1
    return (
      dirtyBuffer.selectedLines.length === span &&
      doesInlineChatSelectionMatchLines(
        dirtyBuffer.selectedLines,
        { ...range, startLine: 1, endLine: span },
        selectedRawText
      )
    )
  }
  const baseline = source?.baselineText
  if (source?.section && (source.dirty || source.liveText !== baseline)) {
    return false
  }
  return (
    baseline !== undefined &&
    (!diskSignature || diskSignature === source?.baselineKey) &&
    (!live?.isDirty || live.liveText === baseline) &&
    doesInlineChatSelectionMatchBufferText(baseline, range, selectedRawText)
  )
}

export function isCurrentInlineChatDraft(win: InlineChatFloatingDraftWindowState) {
  const current = useAppStore.getState().inlineChatFloatingWindow
  return (
    current?.mode === 'draft' &&
    current.composer === win.composer &&
    current.range === win.range &&
    Boolean(win.existingAnchorId || win.range) &&
    areFloatingWindowsEqual(current, win)
  )
}

export function canSubmitInlineChatDraft(win: InlineChatFloatingDraftWindowState) {
  const stillCurrent = () =>
    isInlineChatCurrent(win) &&
    areFloatingWindowsEqual(useAppStore.getState().inlineChatFloatingWindow, win)
  if (win.existingAnchorId || win.viewTarget.kind === 'commit') {
    return stillCurrent()
  }
  const side = win.isDiffOriginalSide
    ? 'original'
    : win.surfaceKind === 'monaco-diff-modified'
      ? 'modified'
      : undefined
  const eligible = () => {
    const state = useAppStore.getState()
    const file = state.openFiles.find((entry) => entry.id === win.fileId)
    const combined = side && file?.diffSource?.startsWith('combined-')
    const area = win.section?.area
    if (win.dirtyBuffer && !inlineChatDraftOwner(state, win)) {
      return null
    }
    if (
      !isCurrentInlineChatSection(state, win) ||
      (combined && (!area || !readInlineChatDraftSource(state, win)?.section))
    ) {
      return null
    }
    if (win.viewTarget.kind === 'index') {
      const path = combined ? win.section?.path : file?.relativePath
      const oid = win.expectedIndexOid
      const capable = state.inlineChatCapabilitiesByHost[win.hostId]?.supportsIndexProof
      if (
        !file ||
        !path ||
        !oid ||
        !(capable ?? win.hostId === 'local') ||
        normalizeInlineChatFileKeyPath(path) !== normalizeInlineChatFileKeyPath(win.filePath) ||
        publishedIndexOid(state, file, path) !== oid
      ) {
        return null
      }
    }
    const viewTarget =
      combined && file ? deriveCombinedSectionTarget(state, file, side, area) : undefined
    if (combined && !viewTarget) {
      return null
    }
    return resolveInlineChatSelectionEligibility({
      state,
      relativePath: win.filePath,
      worktreeId: win.worktreeId,
      side,
      context: { fileId: win.fileId, surfaceKind: win.surfaceKind, viewTarget }
    })
  }
  const initial = eligible()
  if (!initial || initial.hostId !== win.hostId || !win.fileId || initial.fileId !== win.fileId) {
    return false
  }
  flushInlineChatDirtySourceIfRegistered(initial.dirtySourceFileId)
  const state = useAppStore.getState()
  const live = eligible()
  return (
    stillCurrent() &&
    live?.hostId === win.hostId &&
    live.fileId === win.fileId &&
    areInlineChatViewTargetsEqual(live.viewTarget, win.viewTarget) &&
    matchesInlineChatDraftSource(
      win,
      readInlineChatDraftSource(state, win),
      win.section ? undefined : live,
      win.section ? undefined : live.openFile?.lastKnownDiskSignature
    )
  )
}

export function inlineChatMessage(text: string, paths: string[]) {
  const references = paths
    .filter((path) => !isAgentInlineImagePath(path))
    .map(formatNativeChatFileReference)
  return {
    text: [text, ...references].filter(Boolean).join('\n'),
    attachments: paths.filter(isAgentInlineImagePath).map((path) => ({ path, previewUri: path }))
  }
}

export async function inlineChatAttachmentPaths(
  win: InlineChatFloatingThreadWindowState,
  paths: string[],
  active: () => boolean
): Promise<string[]> {
  const target = requireInlineChatRpcTarget(win.hostId)
  if (target.kind === 'local') {
    return paths
  }
  const pairingRevision = getRuntimeEnvironmentRevision(target.environmentId)
  const failure = getInlineChatCopy().attachmentFailed
  const valid = () =>
    active() &&
    isInlineChatCurrent(win) &&
    getRuntimeEnvironmentRevision(target.environmentId) === pairingRevision
  if (pairingRevision === undefined || !valid()) {
    throw new Error(failure)
  }
  const prepared = await prepareNativeChatSessionAttachmentUpload({
    kind: 'runtime-session',
    environmentId: target.environmentId,
    pairingRevision,
    sessionId: win.sessionId
  })
  if (!prepared.ok || !valid()) {
    throw new Error(prepared.ok ? failure : prepared.notice)
  }
  const result = await uploadNativeChatSessionAttachmentPaths(paths, prepared.target)
  const stored = valid() && orderedInlineChatUploadPaths(paths, result)
  if (!stored) {
    throw new Error(failure)
  }
  return stored
}

export function orderedInlineChatUploadPaths(
  paths: readonly string[],
  { uploaded, failed, skipped }: AgentSessionAttachmentPathUploadResult
): string[] | null {
  if (
    failed.length ||
    skipped.length ||
    uploaded.length !== paths.length ||
    paths.some(
      (path, index) => uploaded[index]?.sourcePath !== path || !uploaded[index].path?.trim()
    )
  ) {
    return null
  }
  return uploaded.map((item) => item.path)
}
