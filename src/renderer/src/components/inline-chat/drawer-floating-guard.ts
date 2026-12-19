import type { ExecutionHostId } from '../../../../shared/execution-host/execution-host'
import { getActiveSidebarWorkspaceId } from '../../../../shared/workspace/identity/workspace-scope'
import { selectWorktreeCreationSurfaceShown } from '@/lib/workspace/creation/worktree-creation-surface'
import { resolveInlineChatCanonicalHostId } from '@/runtime/inline-chat/inline-chat-rpc-target'
import { serializeInlineChatViewTargetKey } from '@/store/slices/inline-chat/store-keys'
import type {
  InlineChatFloatingWindowState,
  InlineChatRememberedFileWindow,
  InlineChatSurfaceKind,
  ResolveInlineChatFileInput
} from '@/store/slices/inline-chat/store-types'
import type { FocusedInlineChatEditorState } from '@/store/slices/inline-chat/inline-chat-store-field-lists'
import { selectActiveTabForWorktree } from '@/store/slices/tabs/active-tab-selection'
import type { AppState } from '@/store/types'

export function focusedInlineChatEditor(state: FocusedInlineChatEditorState) {
  const workspace = getActiveSidebarWorkspaceId(state.activeWorkspaceKey, state.activeWorktreeId)
  if (!workspace || state.activeView !== 'terminal' || selectWorktreeCreationSurfaceShown(state)) {
    return null
  }
  const tab = selectActiveTabForWorktree(state, workspace)
  const editorTab = tab?.contentType === 'editor' || tab?.contentType === 'diff'
  const standalone =
    !tab && state.activeTabType === 'editor' && !state.groupsByWorktree[workspace]?.length
  return {
    fileId: editorTab ? tab.entityId : standalone ? state.activeFileId : null,
    tabId: tab?.id,
    workspace: tab?.worktreeId ?? workspace,
    host: tab?.executionHostId ?? state.activeWorkspaceExecutionHostId
  }
}

export function hasInlineChatFile(
  state: AppState,
  fileId: string,
  win: InlineChatRememberedFileWindow
): boolean {
  const tabId = win.rememberedOwner?.editorTabId
  return (
    (!tabId ||
      state.unifiedTabsByWorktree[win.worktreeId]?.some(
        (tab) => tab.id === tabId && tab.entityId === fileId
      ) === true) &&
    state.openFiles.some((file) => file.id === fileId && file.worktreeId === win.worktreeId)
  )
}

export function isInlineChatFrontOwner(
  front: ReturnType<typeof focusedInlineChatEditor>,
  win: InlineChatRememberedFileWindow,
  fileId: string
): boolean {
  return (
    front?.fileId === fileId &&
    (!win.rememberedOwner?.editorTabId || win.rememberedOwner.editorTabId === front.tabId) &&
    front.workspace === win.worktreeId &&
    (!front.host || resolveInlineChatCanonicalHostId(front.host) === win.hostId)
  )
}

export type InlineChatDrawerFloatingOwnerMatcher = {
  readonly sectionKey?: string | null
  readonly hostId: ExecutionHostId
  readonly normalizedWorktree: string
  readonly worktreeId: string
  readonly fileId: string | null
  readonly viewStateId: string | null
  readonly primaryRequest: ResolveInlineChatFileInput
  readonly originalRequest: ResolveInlineChatFileInput | null
  readonly primaryViewTargetKey: string
  readonly originalViewTargetKey: string | null
  readonly primarySurfaceKind: InlineChatSurfaceKind
  readonly originalSurfaceKind: InlineChatSurfaceKind
}

function matchFloatingWindowTargetSide(
  win: InlineChatFloatingWindowState,
  owner: InlineChatDrawerFloatingOwnerMatcher
): 'primary' | 'original' | null {
  const winViewTargetKey = serializeInlineChatViewTargetKey(win.viewTarget)
  if (
    win.filePath === owner.primaryRequest.filePath &&
    winViewTargetKey === owner.primaryViewTargetKey
  ) {
    return 'primary'
  }
  if (
    owner.originalRequest !== null &&
    win.filePath === owner.originalRequest.filePath &&
    winViewTargetKey === owner.originalViewTargetKey
  ) {
    return 'original'
  }
  return null
}

export function doesFloatingWindowBelongToSameDrawerOwner(
  state: AppState,
  win: InlineChatFloatingWindowState,
  owner: InlineChatDrawerFloatingOwnerMatcher,
  checkFrontEditorTab: boolean
): boolean {
  if (
    win.hostId !== owner.hostId ||
    win.worktreeId !== owner.worktreeId ||
    win.fileId !== owner.fileId
  ) {
    return false
  }
  if (owner.fileId === null) {
    if (win.worktree !== owner.normalizedWorktree) {
      return false
    }
    const surfaceMatches =
      win.surfaceKind === owner.primarySurfaceKind ||
      (owner.originalRequest !== null && win.surfaceKind === owner.originalSurfaceKind)
    return surfaceMatches && matchFloatingWindowTargetSide(win, owner) !== null
  }
  if (owner.worktreeId.length === 0 && win.worktree !== owner.normalizedWorktree) {
    return false
  }
  if (
    owner.sectionKey &&
    (win.section?.key !== owner.sectionKey || win.section.viewStateId !== owner.viewStateId)
  ) {
    return false
  }
  if (owner.viewStateId !== null) {
    if (win.rememberedOwner?.editorTabId && win.rememberedOwner.editorTabId !== owner.viewStateId) {
      return false
    }
    const front = checkFrontEditorTab ? focusedInlineChatEditor(state) : null
    if (
      front &&
      (front.workspace !== owner.worktreeId ||
        (front.fileId !== null && front.fileId !== owner.fileId) ||
        (front.tabId && front.tabId !== owner.viewStateId))
    ) {
      return false
    }
  }
  return true
}

/**
 * When a diff surface transitions to render-limited or unverified/unknown, protect the same
 * host/workspace/file/front-tab owner across surface fallbacks (e.g. Markdown -> Monaco) and
 * simultaneous HEAD changes: close matching drafts and obsolete-target writable threads, and
 * downgrade matching-target writable threads to `historyOnly: true`.
 */
export function guardMatchingFloatingWindowForLargeDiffLimit(
  state: AppState,
  owner: InlineChatDrawerFloatingOwnerMatcher
): void {
  if (owner.sectionKey && owner.fileId) {
    state.guardInlineChatSection(owner)
    return
  }
  const activeWin = state.inlineChatFloatingWindow
  const activeMatches =
    activeWin !== null && doesFloatingWindowBelongToSameDrawerOwner(state, activeWin, owner, true)

  if (activeMatches && activeWin !== null) {
    if (activeWin.mode === 'draft') {
      state.closeInlineChatFloatingWindow()
    } else if (activeWin.historyOnly !== true) {
      const matchedSide = matchFloatingWindowTargetSide(activeWin, owner)
      if (matchedSide === null) {
        state.closeInlineChatFloatingWindow()
      } else {
        const nextSurfaceKind =
          matchedSide === 'original' ? owner.originalSurfaceKind : owner.primarySurfaceKind
        state.openInlineChatFloatingWindow({
          hostId: activeWin.hostId,
          worktree: activeWin.worktree,
          worktreeId: activeWin.worktreeId,
          fileId: activeWin.fileId,
          filePath: activeWin.filePath,
          viewTarget: activeWin.viewTarget,
          resolutionKey: activeWin.resolutionKey,
          surfaceKind: nextSurfaceKind,
          anchorId: activeWin.anchorId,
          threadId: activeWin.threadId,
          sessionId: activeWin.sessionId,
          anchorSnapshot: activeWin.anchorSnapshot,
          anchorRect: activeWin.anchorRect,
          historyOnly: true
        })
      }
    }
  }

  if (!activeMatches && owner.fileId !== null) {
    const hidden = state.inlineChatHiddenByFileId[owner.fileId]
    if (
      hidden &&
      (hidden.mode === 'draft' || hidden.historyOnly !== true) &&
      doesFloatingWindowBelongToSameDrawerOwner(
        state,
        { ...hidden, fileId: owner.fileId },
        owner,
        false
      ) &&
      (activeWin === null || activeWin.fileId !== owner.fileId)
    ) {
      state.clearInlineChatFileMemory(owner.fileId)
    }
  }
}

export function guardLimitedSectionWindow(
  state: AppState,
  owner: InlineChatDrawerFloatingOwnerMatcher,
  win: InlineChatFloatingWindowState,
  active: boolean
): InlineChatFloatingWindowState | null {
  const matches = (candidate: InlineChatFloatingWindowState) =>
    doesFloatingWindowBelongToSameDrawerOwner(state, candidate, owner, active) &&
    (candidate.surfaceKind === owner.originalSurfaceKind ||
      candidate.surfaceKind === owner.primarySurfaceKind)
  if (win.mode === 'draft') {
    if (!matches(win)) {
      return win
    }
    const survivor = win.parkedComposers?.findLast(
      (slot) => slot.section?.key !== owner.sectionKey && slot.composer
    )
    if (!survivor) {
      return null
    }
    const { hostId, fileId, worktree, worktreeId, rememberedOwner } = win
    return {
      hostId,
      fileId,
      worktree,
      worktreeId,
      rememberedOwner,
      ...survivor,
      mode: 'thread',
      parkedComposers: win.parkedComposers?.filter(
        (slot) => slot !== survivor && slot.section?.key !== owner.sectionKey
      )
    }
  }
  const parked = win.parkedDraft
  const dropDraft =
    parked && matches({ ...parked, fileId: win.fileId, rememberedOwner: win.rememberedOwner })
  const limitThread = !win.historyOnly && matches(win)
  const slots = win.parkedComposers?.map((slot) =>
    !slot.historyOnly && matches({ ...win, ...slot }) ? { ...slot, historyOnly: true } : slot
  )
  if (
    !dropDraft &&
    !limitThread &&
    !slots?.some((slot, index) => slot !== win.parkedComposers?.[index])
  ) {
    return win
  }
  return {
    ...win,
    parkedComposers: slots,
    parkedDraft: dropDraft ? undefined : parked,
    historyOnly: limitThread || win.historyOnly
  }
}

export function buildDrawerOwnerKey(args: {
  readonly hostId: ExecutionHostId
  readonly worktreeId: string
  readonly normalizedWorktree: string
  readonly fileId: string | null
  readonly normalizedFilePath: string
  readonly viewStateId: string | null
  readonly sectionKey: string | null
}): string {
  return [
    args.hostId,
    args.worktreeId,
    args.normalizedWorktree,
    args.fileId ?? '',
    args.normalizedFilePath,
    args.viewStateId ?? '',
    args.sectionKey ?? ''
  ].join('\0')
}

export function buildDrawerTargetGenerationKey(args: {
  readonly ownerKey: string
  readonly ownerEpoch: number
  readonly primarySurfaceKind: InlineChatSurfaceKind
  readonly primaryBaselineKey: string | null
  readonly originalBaselineKey: string | null
  readonly resolution: {
    readonly primaryViewTargetKey: string
    readonly originalViewTargetKey: string | null
    readonly originalRequest: ResolveInlineChatFileInput | null
    readonly normalizedWorkingTreeOldPath: string | null
    readonly normalizedOriginalWorkingTreeOldPath: string | null
  }
  readonly flags: readonly boolean[]
}): string {
  const { resolution } = args
  return [
    args.ownerKey,
    String(args.ownerEpoch),
    resolution.primaryViewTargetKey,
    resolution.originalViewTargetKey ?? '',
    resolution.originalRequest?.filePath ?? '',
    resolution.normalizedWorkingTreeOldPath ?? '',
    resolution.normalizedOriginalWorkingTreeOldPath ?? '',
    args.primarySurfaceKind,
    args.primaryBaselineKey ?? '',
    args.originalBaselineKey ?? '',
    args.flags.map((flag) => (flag ? '1' : '0')).join('')
  ].join('\0')
}
