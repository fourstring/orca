import type { RightSidebarExplorerView, RightSidebarTab } from '../ui-chrome/ui-chrome-types'
import type {
  AuxiliaryWindowChromeState,
  DetachedSurfaceKind,
  DetachedSurfaceSpec,
  OrcaWindowId,
  WindowBootstrapSnapshot,
  WindowSlotKey
} from './window-descriptor-types'

export type WindowBusErrorCode =
  | 'TARGET_WINDOW_CLOSED'
  | 'TARGET_FRAME_ROTATED'
  | 'SURFACE_NOT_DETACHED'
  | 'RPC_TIMEOUT'
  | 'INVALID_ENVELOPE'
  | 'HANDLER_ERROR'
  | 'AGENT_INPUT_BLOCKED'
  | 'AGENT_TARGET_NOT_FOUND'

export type WindowTrustRejectionCode =
  | 'PRIMARY_OWNER_REQUIRED'
  | 'AUXILIARY_SLOT_OWNERSHIP_REQUIRED'
  | 'MAIN_FRAME_REQUIRED'

export type WindowBusTarget =
  | { kind: 'unicast'; windowId: OrcaWindowId }
  | { kind: 'surface-owner'; surfaceKind: DetachedSurfaceKind }
  | { kind: 'broadcast'; excludeSelf?: boolean }
  | { kind: 'main' }

export type WindowBusEnvelope = {
  messageId: string
  senderWindowId: OrcaWindowId
  senderSlotKey: WindowSlotKey
  target: WindowBusTarget
  serializedPayload: string
}

export type WorktreeKeyedUIPreferenceField =
  | 'gitGraphFiltersByWorktree'
  | 'explorerDisplayRootByWorktree'
  | 'showDotfilesByWorktree'
  | 'notificationsMutedByWorktree'

export type WorktreeKeyedUIPreferencePatch<
  K extends WorktreeKeyedUIPreferenceField = WorktreeKeyedUIPreferenceField
> = {
  field: K
  set?: Record<string, unknown>
  delete?: readonly string[]
}

export type WorkspaceDragTokenRecord = {
  token: string
  issuedByWindowId: OrcaWindowId
  expiresAt: number
}

export type WindowDirtyFileSummary = {
  windowId: OrcaWindowId
  slotKey: WindowSlotKey
  worktreeId: string
  fileId: string
  filePath: string
  relativePath: string
}

export type RightSidebarRouteIntent =
  | { kind: 'open' }
  | { kind: 'set-tab'; tab: RightSidebarTab }
  | { kind: 'set-explorer-view'; view: RightSidebarExplorerView }
  | { kind: 'reveal-file'; filePath: string; worktreeId?: string | null }
  | { kind: 'focus-search'; query?: string; includePattern?: string }
  | { kind: 'focus-ai-vault-search'; query?: string }

export type WorkspaceContextChangedPayload = {
  activeWorktreeId: string | null
  executionHostId: string | null
  creationSurfaceShown: boolean
}

export const MULTI_WINDOW_IPC_CHANNELS = {
  DETACH_SURFACE: 'windows:detach-surface',
  REQUEST_REDOCK: 'windows:request-redock',
  CONFIRM_AUXILIARY_CLOSE: 'window:confirm-auxiliary-close',
  GET_AUXILIARY_UI: 'windows:get-auxiliary-ui',
  PATCH_AUXILIARY_UI: 'windows:patch-auxiliary-ui',
  PATCH_WORKTREE_KEYED_PREFS: 'ui:patchWorktreeKeyedPrefs',
  GET_AUXILIARY_DECKS: 'session:get-auxiliary-decks',
  PATCH_AUXILIARY_DECK: 'session:patch-auxiliary-deck',
  STAGE_AUXILIARY_BEFORE_UNLOAD_SYNC: 'app:stage-auxiliary-before-unload-sync',
  REQUEST_AUXILIARY_CONTENT_WIDTH: 'windows:request-auxiliary-content-width',
  ISSUE_DRAG_TOKEN: 'windows:issue-drag-token',
  REVOKE_DRAG_TOKEN: 'windows:revoke-drag-token',
  DRAG_TOKENS_SYNCED: 'windows:drag-tokens-synced',
  BUS_POST: 'windows:bus-post',
  BUS_MESSAGE: 'windows:bus-message'
} as const

export const AGENT_SELECTION_RPC_NAMESPACE = 'agentSelection'
export const AGENT_SELECTION_DELIVER_METHOD = 'deliverToTarget'
export const AGENT_SELECTION_LAUNCH_METHOD = 'launchNewAgent'

export const REVIEW_NOTES_RPC_NAMESPACE = 'reviewNotes'
export const REVIEW_NOTES_DELIVER_METHOD = 'deliverToTarget'
export const REVIEW_NOTES_LAUNCH_METHOD = 'launchNewAgent'
export const DIFF_COMMENTS_SYNCED_TOPIC = 'diffComments.synced'

export type AuxiliaryDeckGetResult =
  | { status: 'ok'; deck: unknown }
  | { status: 'fenced' | 'unavailable' }

export function isAuxiliaryDeckGetResult(value: unknown): value is AuxiliaryDeckGetResult {
  if (typeof value !== 'object' || value === null || !('status' in value)) {
    return false
  }
  if (value.status === 'fenced' || value.status === 'unavailable') {
    return true
  }
  return value.status === 'ok' && 'deck' in value
}

export type AuxiliaryDeckPatchResult = { status: 'applied' | 'skipped' }

export type OrcaWindowsBridgeApi = {
  readonly bootstrap: WindowBootstrapSnapshot
  readonly canDetachWindows: boolean
  detachSurface: (
    spec: DetachedSurfaceSpec
  ) => Promise<{ ok: boolean; windowId?: OrcaWindowId; reason?: string }>
  requestRedock: (slotKey: WindowSlotKey) => Promise<{ ok: boolean; reason?: string }>
  confirmAuxiliaryClose: (slotKey: WindowSlotKey) => void
  getAuxiliaryUI: (slotKey: WindowSlotKey) => Promise<AuxiliaryWindowChromeState | null>
  patchAuxiliaryUI: (
    slotKey: WindowSlotKey,
    patch: Partial<AuxiliaryWindowChromeState>
  ) => Promise<void>
  patchWorktreeKeyedPrefs: (patch: WorktreeKeyedUIPreferencePatch) => Promise<void>
  getAuxiliaryDecks: (slotKey: WindowSlotKey) => Promise<unknown>
  patchAuxiliaryDeck: (slotKey: WindowSlotKey, deck: unknown) => Promise<AuxiliaryDeckPatchResult>
  /** Queues beforeunload deck state over Electron's FIFO IPC pipe ahead of confirmAuxiliaryClose (true once queued). */
  stageAuxiliaryBeforeUnloadSync: (slotKey: WindowSlotKey, deck: unknown) => boolean
  requestAuxiliaryContentWidth: (minWidth: number) => Promise<void>
  issueDragToken: () => Promise<WorkspaceDragTokenRecord | null>
  revokeDragToken: (token: string) => Promise<void>
  onDragTokensSynced: (
    listener: (tokens: readonly WorkspaceDragTokenRecord[]) => void
  ) => () => void
  busPost: (envelope: WindowBusEnvelope) => void
  onBusMessage: (listener: (envelope: WindowBusEnvelope) => void) => () => void
}
