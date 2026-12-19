import type { AgentSessionAttachmentPathUploadResult } from '../../../../shared/agent-session/agent-session-attachments'
import {
  doesInlineChatSelectionMatchBufferText,
  doesInlineChatSelectionMatchLines
} from '../../../../shared/inline-chat/inline-chat-path-validation'
import { formatNativeChatFileReference } from '../../../../shared/native-chat/input/composer/agent-image-paste'
import { isAgentInlineImagePath } from '../../../../shared/native-chat/input/composer/agent-inline-image-types'
import { resolveInlineChatSelectionEligibility } from '@/components/editor/agent-selection/inline-chat-selection-eligibility'
import { deriveCombinedSectionTarget } from '@/components/editor/agent-selection/inline-chat-view-target-derivation'
import {
  flushInlineChatDirtySourceIfRegistered,
  buildInlineChatDirtyBufferSafely,
  resolveInlineChatContentProof,
  verifiedIndexSelectionOid
} from '@/components/editor/agent-selection/inline-chat-selection-verification'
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
} from '@/store/slices/inline-chat/draft-source'
import {
  areFloatingWindowsEqual,
  areInlineChatViewTargetsEqual
} from '@/store/slices/inline-chat/state-equality'
import type {
  InlineChatFloatingDraftWindowState,
  InlineChatFloatingThreadWindowState
} from '@/store/slices/inline-chat/store-types'
import { isInlineChatCurrent } from './floating-owner'

type DraftSelection = Pick<
  InlineChatFloatingDraftWindowState,
  'range' | 'selectedRawText' | 'dirtyBuffer' | 'indexBaselineKey' | 'viewTarget' | 'section'
> &
  Partial<Pick<InlineChatFloatingDraftWindowState, 'proof' | 'surfaceKind'>>

export function matchesInlineChatDraftSource(
  {
    range,
    selectedRawText,
    dirtyBuffer,
    indexBaselineKey,
    viewTarget,
    section,
    proof,
    surfaceKind
  }: DraftSelection,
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
  const stripDirtyBom =
    surfaceKind === 'markdown-preview' ||
    surfaceKind === 'rich-markdown' ||
    proof?.dirtyBufferHasHiddenBom === true
  if (dirtyBuffer && !section && surfaceKind === 'monaco-diff-modified') {
    if (
      !source ||
      source.section ||
      source.surfaceKind !== surfaceKind ||
      source.viewStateId !== proof?.viewStateId ||
      source.pairingRevision !== proof.pairingRevision ||
      source.baselineKey !== proof.baselineKey ||
      !live?.isDirty ||
      live.liveText === undefined
    ) {
      return false
    }
    if (dirtyBuffer.kind === 'full') {
      return (
        live.liveText === dirtyBuffer.content &&
        doesInlineChatSelectionMatchBufferText(
          live.liveText,
          range,
          selectedRawText,
          proof?.dirtyBufferHasHiddenBom === true
        )
      )
    }
    const rebuilt = buildInlineChatDirtyBufferSafely({
      viewTarget,
      isDiffOriginalSide: false,
      isDirty: true,
      liveText: live.liveText,
      baselineText: source.baselineText,
      range
    })
    if (!rebuilt.ok || JSON.stringify(rebuilt.dirtyBuffer) !== JSON.stringify(dirtyBuffer)) {
      return false
    }
  }
  if (
    dirtyBuffer &&
    source?.section &&
    (!source.baselineKey ||
      source.liveText === undefined ||
      (dirtyBuffer.kind === 'full'
        ? source.liveText !== dirtyBuffer.content
        : !section?.liveRevision || section.liveRevision !== source.section.liveRevision))
  ) {
    return false
  }
  if (dirtyBuffer?.kind === 'full') {
    return doesInlineChatSelectionMatchBufferText(
      dirtyBuffer.content,
      range,
      selectedRawText,
      stripDirtyBom
    )
  }
  if (dirtyBuffer?.kind === 'hunks') {
    const span = range.endLine - range.startLine + 1
    return (
      dirtyBuffer.selectedLines.length === span &&
      doesInlineChatSelectionMatchLines(
        dirtyBuffer.selectedLines,
        { ...range, startLine: 1, endLine: span },
        selectedRawText,
        range.startLine === 1 && stripDirtyBom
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

export function createContentProof(win: InlineChatFloatingDraftWindowState) {
  return resolveInlineChatContentProof(
    win.existingAnchorId ? undefined : win.proof?.contentDigest,
    win.hostId,
    getInlineChatCopy().sendFailed
  )
}

export function canSubmitInlineChatDraft(win: InlineChatFloatingDraftWindowState) {
  const stillCurrent = () =>
    isInlineChatCurrent(win) &&
    areFloatingWindowsEqual(useAppStore.getState().inlineChatFloatingWindow, win)
  if (win.existingAnchorId || win.viewTarget.kind === 'commit') {
    return stillCurrent()
  }
  if (win.viewTarget.kind === 'index') {
    const state = useAppStore.getState()
    const owner = inlineChatDraftOwner(state, win)
    return Boolean(
      stillCurrent() &&
      owner &&
      win.expectedIndexOid &&
      verifiedIndexSelectionOid(state, win, owner.viewStateId) === win.expectedIndexOid &&
      matchesInlineChatDraftSource(win, readInlineChatDraftSource(state, win))
    )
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
    const viewTarget =
      combined && file
        ? deriveCombinedSectionTarget(state, file, side, area, win.section?.fileRepoHeadSha)
        : undefined
    if (combined && !viewTarget) {
      return null
    }
    return resolveInlineChatSelectionEligibility({
      state,
      relativePath: win.filePath,
      worktreeId: win.worktreeId,
      side,
      context: {
        fileId: win.fileId,
        surfaceKind: win.surfaceKind,
        viewTarget,
        fileRepoHeadSha: readInlineChatDraftSource(state, win)?.fileRepoHeadSha
      }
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
  const mismatch =
    failed.length ||
    skipped.length ||
    uploaded.length !== paths.length ||
    paths.some((p, i) => uploaded[i]?.sourcePath !== p || !uploaded[i].path?.trim())
  return mismatch ? null : uploaded.map((item) => item.path)
}
