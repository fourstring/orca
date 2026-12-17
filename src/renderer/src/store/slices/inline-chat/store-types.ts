import type { ExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import type { NativeChatAgent } from '../../../../../shared/agent-launch/permissions/agent-chat-permission-support'
import type { AgentChatPermissionMode } from '../../../../../shared/agent-launch/permissions/agent-chat-permission-mode'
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
export type { InlineChatFloatingGeometry, InlineChatFloatingViewport } from './store-keys'
import type {
  InlineChatFloatingGeometry,
  InlineChatFileResolutionKeyInput,
  InlineChatSectionOwner,
  InlineChatSelectionProof,
  InlineChatFloatingViewport
} from './store-keys'
import type { InlineChatReanchors } from './slice-commit'
import type { InlineChatDrawerFloatingOwnerMatcher } from '@/components/inline-chat/drawer-floating-guard'

export type InlineChatSurfaceKind =
  | 'monaco-file'
  | 'monaco-diff-original'
  | 'monaco-diff-modified'
  | 'rich-markdown'
  | 'markdown-preview'

export type InlineChatAnchorRect = { top: number; left: number; width: number; height: number }

export type InlineChatRecovery = {
  text: string
  paths: string[]
  uploadedPaths?: string[]
  error?: string
}

export type InlineChatComposerState = InlineChatRecovery & {
  selection?: { start: number; end: number; direction: 'forward' | 'backward' | 'none' }
  agent: NativeChatAgent
  permission: AgentChatPermissionMode
  model?: string
  options?: Record<string, string>
  delegated?: readonly string[]
  attempt?: {
    clientOperationId: string
    clientMessageId: string
    pending: boolean
    error?: string
    recovered?: InlineChatRecovery
  }
}

export type InlineChatParkedComposer = Pick<
  InlineChatFloatingThreadWindowState,
  | 'anchorId'
  | 'threadId'
  | 'sessionId'
  | 'composer'
  | 'filePath'
  | 'viewTarget'
  | 'resolutionKey'
  | 'surfaceKind'
  | 'section'
  | 'anchorRect'
  | 'historyOnly'
  | 'anchorSnapshot'
> & { composerId: string }

type InlineChatFloatingWindowBase = {
  section?: InlineChatSectionOwner
  hostId: ExecutionHostId
  worktree: string
  worktreeId: string
  fileId: string | null
  filePath: string
  viewTarget: InlineChatViewTarget
  resolutionKey: string | null
  surfaceKind: InlineChatSurfaceKind
  anchorRect: InlineChatAnchorRect | null
  composer?: InlineChatComposerState
  composerId?: string
  parkedComposers?: InlineChatParkedComposer[]
  rememberedOwner?: { editorTabId?: string; path: string; pairingRevision?: number }
}

export type InlineChatFloatingThreadWindowState = InlineChatFloatingWindowBase & {
  mode: 'thread'
  historyOnly?: boolean
  parkedDraft?: Omit<
    InlineChatFloatingDraftWindowState,
    'fileId' | 'parkedComposers' | 'rememberedOwner'
  >
  anchorId: string
  threadId: string
  sessionId: string
  anchorSnapshot: ResolvedInlineAnchor | null
}

export type InlineChatFloatingDraftWindowState = InlineChatFloatingWindowBase & {
  proof?: InlineChatSelectionProof
  mode: 'draft'
  draftId: string
  existingAnchorId: string | null
  indexBaselineKey?: string | null
  expectedIndexOid?: string
  reanchor?: { from: string; path: string; phase: 'event' | 'reply' | 'confirmed' }
  range: InlineChatLineRange | null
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
  | Omit<InlineChatFloatingThreadWindowState, 'fileId'>
  | Omit<InlineChatFloatingDraftWindowState, 'fileId'>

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

export type ResolveInlineChatFileInput = InlineChatFileResolutionKeyInput

export type ResolveInlineChatFileOptions = {
  signal?: AbortSignal
  background?: boolean
  wake?: boolean
}

export type OpenInlineChatFloatingWindowInput = Omit<
  InlineChatFloatingThreadWindowState,
  'mode' | 'hostId' | 'anchorRect' | 'resolutionKey' | 'anchorSnapshot'
> & {
  hostId?: ExecutionHostId | null
  resolutionKey?: string | null
  anchorSnapshot?: ResolvedInlineAnchor | null
  anchorRect?: InlineChatAnchorRect | null
}

export type OpenInlineChatDraftInput = Omit<
  InlineChatFloatingDraftWindowState,
  | 'mode'
  | 'draftId'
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
  draftId?: string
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
  /** Target execution host id, or explicit `null` for the local desktop host. */
  hostId: ExecutionHostId | null
  signal?: AbortSignal
  selectForkIf?: () => boolean
}

export type InlineChatCreateMutationOptions = InlineChatMutationOptions & {
  draftId?: string
  composerId?: string
  resolutionKey?: string | null
  openInFloatingWindow?: Pick<
    InlineChatFloatingWindowBase,
    'worktreeId' | 'filePath' | 'viewTarget' | 'surfaceKind'
  > &
    Partial<Pick<InlineChatFloatingWindowBase, 'fileId' | 'anchorRect'>>
}

export type InlineChatReanchorMutationOptions = InlineChatMutationOptions &
  Partial<Pick<InlineChatFloatingWindowBase, 'resolutionKey' | 'surfaceKind'>>

export type InlineChatInvalidateRepoOptions = {
  remoteKeys?: readonly string[]
  filePaths?: readonly string[]
  refreshLoaded?: boolean
}

export type InlineChatSlice = {
  guardInlineChatSection: (owner: InlineChatDrawerFloatingOwnerMatcher) => void
  observeInlineChatAnchorChange: InlineChatReanchors['observe']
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
  openInlineChatFloatingWindow: (input: OpenInlineChatFloatingWindowInput) => void
  openInlineChatDraft: (input: OpenInlineChatDraftInput, viewStateId?: string | null) => void
  closeInlineChatFloatingWindow: () => void
  hideInlineChatFloatingWindowForFile: (
    fileId: string,
    owner?: InlineChatFloatingWindowBase['rememberedOwner']
  ) => void
  restoreInlineChatFloatingWindowForFile: (fileId: string) => void
  clearInlineChatFileMemory: (fileId: string) => void
  selectInlineChatThread: (input: SelectInlineChatThreadInput) => void
  setInlineChatFloatingGeometry: (
    geometry: Partial<InlineChatFloatingGeometry>,
    viewport?: InlineChatFloatingViewport,
    options?: { persist?: boolean }
  ) => void
  setInlineChatFloatingAnchorRect: (anchorRect: InlineChatAnchorRect | null) => void
  createInlineChat: (
    params: InlineChatCreateRequest,
    options: InlineChatCreateMutationOptions
  ) => Promise<InlineChatCreateResult>
  forkInlineChat: (
    params: InlineChatForkRequest,
    options: InlineChatMutationOptions
  ) => Promise<InlineChatForkResult>
  branchInlineChatInWorkspace: (
    params: InlineChatBranchInWorkspaceRequest,
    options: InlineChatMutationOptions
  ) => Promise<InlineChatForkResult>
  reanchorInlineChat: (
    params: InlineChatReanchorRequest,
    options: InlineChatReanchorMutationOptions
  ) => Promise<InlineChatReanchorResult>
  renameInlineChatThread: (
    params: InlineChatRenameThreadRequest,
    options: InlineChatMutationOptions
  ) => Promise<{ thread: ResolvedInlineChatThread }>
  deleteInlineChatThread: (
    params: InlineChatDeleteThreadRequest,
    options: InlineChatMutationOptions
  ) => Promise<InlineChatDeleteResult>
  deleteInlineChatAnchor: (
    params: InlineChatDeleteAnchorRequest,
    options: InlineChatMutationOptions
  ) => Promise<InlineChatDeleteResult>
}
