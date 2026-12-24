import type { BotOpenRequest } from '../../../shared/window-ownership/bot-open-request'
import type {
  NoteReservationMutationRequest,
  NoteReservationMutationResult,
  NoteReservationQueryRequest,
  NoteReservationQueryResult,
  NoteReservationReleaseRequest,
  NoteReservationsChangedNotice
} from '../../../shared/window-ownership/window-note-reservation'
import type {
  WindowOperation,
  WindowReceipt,
  WindowRequest,
  WindowRequestHandlers
} from '../../../shared/window-ownership/window-request'
import type {
  ExplicitOpenFileListRequest,
  ExplicitOpenFileListResult,
  ExplicitOpenFileRequest,
  ExplicitOpenFileResult
} from '../../../shared/window-ownership/window-open-file'
import type {
  WindowOwnershipSnapshot,
  WindowWorkspaceRef
} from '../../../shared/window-ownership/window-claims'
import type { PreloadWindowKind } from '../../../shared/window-ownership/window-identity-arguments'
import type {
  AcceptReleaseDraftsRequest,
  AcceptReleaseDraftsResult,
  ConfirmDraftAdoptionEntry,
  ConfirmDraftAdoptionResult,
  OtherWindowTabOverview,
  OwnershipAgentLaunchAck,
  OwnershipAgentLaunchRequest,
  OwnershipAgentLaunchResult,
  OwnershipCreatedElsewhereNotice,
  OwnershipHeldInputSettledNotice,
  OwnershipMoveFailedNotice,
  OwnershipMovedNotice,
  OwnershipReleaseRequest,
  OwnershipReleaseResponse,
  OwnershipReleaseSettledNotice,
  PendingViewStateQueryRequest,
  PendingViewStateQueryResult,
  ReleaseHoldQueryResult,
  TabViewStateHandoffV1,
  TabViewStateSettlement
} from '../../../shared/window-ownership/window-ownership-contracts'

export type WindowRequestsApi = {
  [Operation in WindowOperation]: (
    request: Extract<WindowRequest, { op: Operation }>
  ) => Promise<WindowReceipt>
} & {
  nextId: () => number
  listen: (handlers: WindowRequestHandlers) => () => void
}

export type WindowNoteReservationsApi = {
  query: (request: NoteReservationQueryRequest) => Promise<NoteReservationQueryResult>
  releaseUnconfirmed: (
    request: NoteReservationReleaseRequest
  ) => Promise<NoteReservationMutationResult>
  confirmCleaned: (
    request: NoteReservationMutationRequest
  ) => Promise<NoteReservationMutationResult>
  onChanged: (callback: (notice: NoteReservationsChangedNotice) => void) => () => void
}

export type WindowOwnershipApi = {
  requests?: WindowRequestsApi
  noteReservations?: WindowNoteReservationsApi
  listExplicitOpenFileWindows?: (
    request: ExplicitOpenFileListRequest
  ) => Promise<ExplicitOpenFileListResult>
  openFileInWindow?: (request: ExplicitOpenFileRequest) => Promise<ExplicitOpenFileResult>
  readonly windowKey: string
  readonly windowKind: PreloadWindowKind
  get: () => Promise<WindowOwnershipSnapshot>
  dropTarget?: (screenX: number, screenY: number) => Promise<string | null>
  listOtherWindowTabs?: () => Promise<readonly OtherWindowTabOverview[]>
  onChanged: (callback: (snapshot: WindowOwnershipSnapshot) => void) => () => void
  onMoved: (callback: (notice: OwnershipMovedNotice) => void) => () => void
  onMoveFailed: (callback: (notice: OwnershipMoveFailedNotice) => void) => () => void
  onCreatedElsewhere: (callback: (notice: OwnershipCreatedElsewhereNotice) => void) => () => void
  select: (
    workspace: WindowWorkspaceRef,
    options?: { focus?: boolean; tabId?: string; portUrl?: string; revealFolderPath?: string }
  ) => Promise<{ ok: boolean }>
  openBot?: (request: BotOpenRequest) => Promise<{ ok: boolean }>
  onBotOpen?: (callback: (request: BotOpenRequest) => void) => () => void
  consumePendingBotOpen?: () => Promise<BotOpenRequest | null>
  onMoveRemoteFolderToNewWindow?: (callback: (ref: WindowWorkspaceRef) => void) => () => void
  launchAgent: (request: OwnershipAgentLaunchRequest) => Promise<OwnershipAgentLaunchResult>
  onLaunchAgent: (callback: (request: OwnershipAgentLaunchRequest) => void) => () => void
  replyLaunchAgentResult: (ack: OwnershipAgentLaunchAck) => void
  onRelease: (callback: (request: OwnershipReleaseRequest) => void) => () => void
  onReleaseAborted: (callback: (payload: { transferId: string }) => void) => () => void
  onReleaseSettled?: (callback: (notice: OwnershipReleaseSettledNotice) => void) => () => void
  onHeldInputSettled?: (callback: (notice: OwnershipHeldInputSettledNotice) => void) => () => void
  replyReleased: (response: OwnershipReleaseResponse) => void
  acceptReleaseDrafts?: (request: AcceptReleaseDraftsRequest) => Promise<AcceptReleaseDraftsResult>
  confirmDraftAdoption?: (
    entries: readonly ConfirmDraftAdoptionEntry[]
  ) => Promise<ConfirmDraftAdoptionResult>
  queryOrCancelRelease?: (request: {
    readonly transferId: string
    readonly cancelIfStuck?: boolean
  }) => Promise<ReleaseHoldQueryResult>
  onViewStateHandoff?: (callback: (handoff: TabViewStateHandoffV1) => void) => () => void
  queryPendingViewStateHandoffs?: (
    request: PendingViewStateQueryRequest
  ) => Promise<PendingViewStateQueryResult>
  settleViewStateHandoff?: (settlement: TabViewStateSettlement) => Promise<void>
}
