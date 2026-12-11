import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type {
  InlineChatCapabilities,
  InlineChatCreateResult,
  InlineChatDeleteResult,
  InlineChatDirtyBufferPayload,
  InlineChatForkResult,
  InlineChatLineRange,
  InlineChatReanchorResult,
  InlineChatViewTarget,
  ResolvedInlineAnchor,
  ResolvedInlineChatThread,
  ResolveInlineChatsForFileResult
} from '../../../../../shared/inline-chat/inline-chat-types'
import type {
  InlineChatBranchInWorkspaceRequest,
  InlineChatCreateRequest,
  InlineChatDeleteAnchorRequest,
  InlineChatDeleteThreadRequest,
  InlineChatForkRequest,
  InlineChatReanchorRequest,
  InlineChatRenameThreadRequest
} from '@/runtime/inline-chat/inline-chat-rpc-client'
import type {
  InlineChatFloatingGeometry,
  InlineChatFloatingViewport
} from './inline-chat-floating-geometry'

export type { InlineChatFloatingGeometry, InlineChatFloatingViewport }

export type InlineChatSurfaceKind =
  | 'monaco-file'
  | 'monaco-diff-original'
  | 'monaco-diff-modified'
  | 'rich-markdown'
  | 'markdown-preview'

export type InlineChatAnchorRect = {
  top: number
  left: number
  width: number
  height: number
}

type InlineChatFloatingWindowBase = {
  hostId: ExecutionHostId
  worktree: string
  worktreeId: string
  fileId: string | null
  filePath: string
  viewTarget: InlineChatViewTarget
  resolutionKey: string | null
  surfaceKind: InlineChatSurfaceKind
  anchorRect: InlineChatAnchorRect | null
  hidden: boolean
}

export type InlineChatFloatingThreadWindowState = InlineChatFloatingWindowBase & {
  mode: 'thread'
  anchorId: string
  threadId: string
  sessionId: string
  anchorSnapshot: ResolvedInlineAnchor | null
}

export type InlineChatFloatingDraftWindowState = InlineChatFloatingWindowBase & {
  mode: 'draft'
  existingAnchorId: string | null
  range: InlineChatLineRange
  selectedRawText: string
  selectedVisibleText: string | null
  visibleTextOccurrence: number | null
  mdBlockStartLine: number | null
  mdBlockEndLine: number | null
  languageId: string | null
  isDiffOriginalSide: boolean
  dirtyBuffer?: InlineChatDirtyBufferPayload
}

export type InlineChatFloatingWindowState =
  | InlineChatFloatingThreadWindowState
  | InlineChatFloatingDraftWindowState

export type InlineChatRememberedFileWindow =
  | Omit<InlineChatFloatingThreadWindowState, 'fileId' | 'hidden'>
  | Omit<InlineChatFloatingDraftWindowState, 'fileId' | 'hidden'>

export type InlineChatFileResolutionRequest = {
  hostId: ExecutionHostId
  worktree: string
  filePath: string
  viewTarget: InlineChatViewTarget
  workingTreeOldPath?: string
  includeNonAncestorUnanchored: boolean
}

export type InlineChatFileResolutionEntry = {
  key: string
  request: InlineChatFileResolutionRequest
  status: 'loading' | 'ready' | 'error'
  result: ResolveInlineChatsForFileResult | null
  error: string | null
  stale: boolean
  generation: number
  updatedAt: number
}

export type ResolveInlineChatFileInput = {
  hostId?: ExecutionHostId | null
  worktree: string
  filePath: string
  viewTarget: InlineChatViewTarget
  workingTreeOldPath?: string
  includeNonAncestorUnanchored?: boolean
}

export type ResolveInlineChatFileOptions = {
  signal?: AbortSignal
  background?: boolean
  wake?: boolean
}

export type OpenInlineChatFloatingWindowInput = Omit<
  InlineChatFloatingThreadWindowState,
  'mode' | 'hidden' | 'hostId' | 'anchorRect' | 'resolutionKey' | 'anchorSnapshot'
> & {
  hostId?: ExecutionHostId | null
  resolutionKey?: string | null
  anchorSnapshot?: ResolvedInlineAnchor | null
  anchorRect?: InlineChatAnchorRect | null
}

export type OpenInlineChatDraftInput = Omit<
  InlineChatFloatingDraftWindowState,
  | 'mode'
  | 'hidden'
  | 'hostId'
  | 'anchorRect'
  | 'resolutionKey'
  | 'existingAnchorId'
  | 'selectedVisibleText'
  | 'visibleTextOccurrence'
  | 'mdBlockStartLine'
  | 'mdBlockEndLine'
  | 'languageId'
  | 'isDiffOriginalSide'
> & {
  hostId?: ExecutionHostId | null
  resolutionKey?: string | null
  existingAnchorId?: string | null
  selectedVisibleText?: string | null
  visibleTextOccurrence?: number | null
  mdBlockStartLine?: number | null
  mdBlockEndLine?: number | null
  languageId?: string | null
  isDiffOriginalSide?: boolean
  anchorRect?: InlineChatAnchorRect | null
}

export type SelectInlineChatThreadInput = {
  anchorId?: string
  threadId: string
  sessionId: string
  anchorSnapshot?: ResolvedInlineAnchor | null
}

export type InlineChatMutationOptions = {
  hostId?: ExecutionHostId | null
  signal?: AbortSignal
}

export type InlineChatCreateMutationOptions = InlineChatMutationOptions & {
  resolutionKey?: string | null
  openInFloatingWindow?: {
    worktreeId: string
    fileId?: string | null
    filePath: string
    viewTarget: InlineChatViewTarget
    surfaceKind: InlineChatSurfaceKind
    anchorRect?: InlineChatAnchorRect | null
  }
}

export type InlineChatReanchorMutationOptions = InlineChatMutationOptions & {
  resolutionKey?: string | null
}

export type InlineChatInvalidateRepoOptions = {
  remoteKeys?: readonly string[]
  filePaths?: readonly string[]
  refreshLoaded?: boolean
}

export type InlineChatSlice = {
  inlineChatCapabilitiesByHost: Record<string, InlineChatCapabilities>
  inlineChatFileResolutions: Record<string, InlineChatFileResolutionEntry>
  inlineChatFloatingWindow: InlineChatFloatingWindowState | null
  inlineChatFloatingGeometry: InlineChatFloatingGeometry
  inlineChatHiddenByFileId: Record<string, InlineChatRememberedFileWindow>
  loadInlineChatCapabilities: (
    hostId?: ExecutionHostId | null,
    options?: { force?: boolean }
  ) => Promise<InlineChatCapabilities>
  resolveInlineChatFile: (
    params: ResolveInlineChatFileInput,
    options?: ResolveInlineChatFileOptions
  ) => Promise<ResolveInlineChatsForFileResult | null>
  invalidateInlineChatRepo: (
    hostId: ExecutionHostId | null | undefined,
    repoCommonDirKey: string,
    options?: InlineChatInvalidateRepoOptions
  ) => void
  invalidateInlineChatWorktree: (
    worktree: string,
    hostId?: ExecutionHostId | null,
    options?: { refreshLoaded?: boolean }
  ) => void
  evictInlineChatFileResolution: (key: string) => void
  evictInlineChatWorktreeResolutions: (worktree: string, hostId?: ExecutionHostId | null) => void
  ensureInlineChatRepoSubscribed: (
    hostId: ExecutionHostId | null | undefined,
    repoCommonDirKey: string,
    remoteKeys?: readonly string[]
  ) => () => void
  releaseInlineChatRepoSubscription: (
    hostId: ExecutionHostId | null | undefined,
    repoCommonDirKey: string
  ) => void
  openInlineChatFloatingWindow: (input: OpenInlineChatFloatingWindowInput) => void
  openInlineChatDraft: (input: OpenInlineChatDraftInput) => void
  closeInlineChatFloatingWindow: () => void
  hideInlineChatFloatingWindowForFile: (fileId: string) => void
  restoreInlineChatFloatingWindowForFile: (fileId: string) => void
  clearInlineChatFileMemory: (fileId: string) => void
  selectInlineChatThread: (input: SelectInlineChatThreadInput) => void
  setInlineChatFloatingGeometry: (
    geometry: Partial<InlineChatFloatingGeometry>,
    viewport?: InlineChatFloatingViewport
  ) => void
  setInlineChatFloatingAnchorRect: (anchorRect: InlineChatAnchorRect | null) => void
  createInlineChat: (
    params: InlineChatCreateRequest,
    options?: InlineChatCreateMutationOptions
  ) => Promise<InlineChatCreateResult>
  forkInlineChat: (
    params: InlineChatForkRequest,
    options?: InlineChatMutationOptions
  ) => Promise<InlineChatForkResult>
  branchInlineChatInWorkspace: (
    params: InlineChatBranchInWorkspaceRequest,
    options?: InlineChatMutationOptions
  ) => Promise<InlineChatForkResult>
  reanchorInlineChat: (
    params: InlineChatReanchorRequest,
    options?: InlineChatReanchorMutationOptions
  ) => Promise<InlineChatReanchorResult>
  renameInlineChatThread: (
    params: InlineChatRenameThreadRequest,
    options?: InlineChatMutationOptions
  ) => Promise<{ thread: ResolvedInlineChatThread }>
  deleteInlineChatThread: (
    params: InlineChatDeleteThreadRequest,
    options?: InlineChatMutationOptions
  ) => Promise<InlineChatDeleteResult>
  deleteInlineChatAnchor: (
    params: InlineChatDeleteAnchorRequest,
    options?: InlineChatMutationOptions
  ) => Promise<InlineChatDeleteResult>
}
