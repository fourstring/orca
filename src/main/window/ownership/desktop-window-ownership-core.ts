import {
  MAIN_WINDOW_KEY,
  type WindowClaim,
  type WindowOwnershipPayload,
  type WindowOwnershipSnapshot,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import type {
  AcceptReleaseDraftsRequest,
  AcceptReleaseDraftsResult,
  ConfirmDraftAdoptionEntry,
  ConfirmDraftAdoptionResult,
  OtherWindowTabOverview,
  PendingViewStateQueryResult,
  PendingViewStateQueryTab,
  ReleaseHoldQueryResult,
  TabViewStateSettlement,
  WindowBoundsRect
} from '../../../shared/window-ownership/window-ownership-contracts'
import {
  settleHeldPtyInput,
  type MainHeldPtyInputSegment
} from '../../ipc/pty/delivery/pty-window-holder-bridge'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import type {
  WindowRouteQuery,
  WindowRouteResult
} from '../../../shared/window-ownership/window-request-route'
import type {
  ExplicitOpenFileCommitCoreArgs,
  ExplicitOpenFileCommitResult,
  ExplicitOpenFileListCoreArgs,
  ExplicitOpenFileListResult,
  ExplicitOpenFileWaitPublishedCoreArgs,
  ExplicitOpenFileWaitPublishedResult
} from '../../../shared/window-ownership/window-open-file'
import { appWindowByKey } from '../app-window-registry'
import type { SecondaryAppWindowKind } from '../window-list/window-list-types'
import { waitUntilDesktopWindowReady } from './desktop-window-readiness'
import {
  runCommitExplicitOpenCoreCall,
  runListExplicitOpenCoreCall,
  runWaitExplicitOpenPublishedCoreCall,
  runWindowRouteCoreCall
} from '../../runtime/window-ownership/window-explicit-open-paired-root'

export type DesktopRestoredWindowRecord = {
  readonly kind: SecondaryAppWindowKind
  readonly payload: WindowOwnershipPayload
  readonly title: string | null
}

/**
 * Ownership callbacks required by the Electron window host.
 * Implemented in-process in main mode and over the control channel in backend mode.
 */
export type DesktopWindowOwnershipCore = {
  resolveWindowRoute?(query: WindowRouteQuery, signal: AbortSignal): Promise<WindowRouteResult>
  listExplicitOpenWindows?(
    args: ExplicitOpenFileListCoreArgs,
    signal: AbortSignal
  ): Promise<ExplicitOpenFileListResult>
  commitExplicitOpenFile?(
    args: ExplicitOpenFileCommitCoreArgs,
    signal: AbortSignal
  ): Promise<ExplicitOpenFileCommitResult>
  waitExplicitOpenTargetPublished?(
    args: ExplicitOpenFileWaitPublishedCoreArgs,
    signal: AbortSignal
  ): Promise<ExplicitOpenFileWaitPublishedResult>
  windowRouteLifetime?(): AbortSignal
  ownerOf(ws: WorkspaceIdentity): string
  ownerOfTab(ws: WorkspaceIdentity, tabId: string): string
  hasNonMainOwners(): boolean
  hasWindowClaims?(windowKey: string): boolean
  isWindowClosing(windowKey: string): boolean
  claimsSnapshot(): Promise<WindowOwnershipSnapshot>
  listOtherWindowTabs(
    askingWindowKey: string
  ): Promise<readonly OtherWindowTabOverview[]> | readonly OtherWindowTabOverview[]
  handleWindowClosing(windowKey: string, bounds: WindowBoundsRect | null): Promise<boolean>
  handleWindowUnregistered(windowKey: string): Promise<void> | void
  handleWindowRendererGone(
    windowKey: string,
    expectedRendererId?: number | null
  ): Promise<void> | void
  waitForOwnershipSettled(): Promise<void>
  waitUntilWindowReady(windowKey: string, timeoutMs: number): Promise<boolean>
  deliverLateHeldInput(
    ptyId: string,
    segments: readonly MainHeldPtyInputSegment[],
    allowedWorkspaces: ReadonlySet<WorkspaceIdentity>,
    rendererId?: number
  ): void
  acceptReleaseDrafts?(
    windowKey: string,
    request: AcceptReleaseDraftsRequest
  ): Promise<AcceptReleaseDraftsResult> | AcceptReleaseDraftsResult
  confirmDraftAdoption?(
    windowKey: string,
    entries: readonly ConfirmDraftAdoptionEntry[]
  ): Promise<ConfirmDraftAdoptionResult> | ConfirmDraftAdoptionResult
  queryOrCancelRelease?(
    windowKey: string,
    transferId: string,
    cancelIfStuck?: boolean
  ): Promise<ReleaseHoldQueryResult> | ReleaseHoldQueryResult
  queryPendingViewStateHandoffs?(
    windowKey: string,
    docGeneration: string,
    tabs: readonly PendingViewStateQueryTab[]
  ): Promise<PendingViewStateQueryResult> | PendingViewStateQueryResult
  settleViewStateHandoff?(
    windowKey: string,
    docGeneration: string,
    settlement: TabViewStateSettlement
  ): Promise<void> | void
  clearStaleViewStateDocument?(windowKey: string, currentDoc: string): void
  restoredWindow(windowKey: string): DesktopRestoredWindowRecord | undefined
  hasLayoutSubscription?(windowKey: string): boolean
  describeClaimsTitle?(claims: readonly WindowClaim[]): string | null
}

export type InProcessDesktopWindowOwnershipCoreDeps = {
  readonly runtime: OrcaRuntimeService
  readonly movePtyToOwnerKey: (
    ptyId: string,
    targetWindowKey: string,
    heldInput?: readonly MainHeldPtyInputSegment[]
  ) => boolean
}

export function createInProcessDesktopWindowOwnershipCore(
  deps: InProcessDesktopWindowOwnershipCoreDeps
): DesktopWindowOwnershipCore {
  const { runtime, movePtyToOwnerKey } = deps
  const ownership = runtime.windowOwnership
  return {
    resolveWindowRoute: (query, signal) =>
      runWindowRouteCoreCall(ownership, runtime.splitWorkspaces, query, signal),
    listExplicitOpenWindows: (args, signal) =>
      runListExplicitOpenCoreCall(ownership, runtime.splitWorkspaces, args, signal),
    commitExplicitOpenFile: (args, signal) =>
      runCommitExplicitOpenCoreCall(ownership, runtime.splitWorkspaces, args, signal),
    waitExplicitOpenTargetPublished: (args, signal) =>
      runWaitExplicitOpenPublishedCoreCall(ownership, runtime.splitWorkspaces, args, signal),
    ownerOf: (ws) => ownership.ownerOf(ws),
    ownerOfTab: (ws, tabId) => ownership.groups.ownerOfTab(ws, tabId),
    hasNonMainOwners: () => ownership.hasNonMainOwners(),
    hasWindowClaims: (windowKey) => ownership.hasWindowClaims(windowKey),
    isWindowClosing: (windowKey) => ownership.isWindowClosing(windowKey),
    claimsSnapshot: async () => {
      await ownership.claimsReady
      return ownership.claimsSnapshot()
    },
    listOtherWindowTabs: (askingWindowKey) => ownership.groups.listOtherWindowTabs(askingWindowKey),
    handleWindowClosing: (windowKey, bounds) => ownership.handleWindowClosing(windowKey, bounds),
    handleWindowUnregistered: (windowKey) => ownership.handleWindowUnregistered(windowKey),
    handleWindowRendererGone: (windowKey, expectedRendererId) =>
      ownership.handleWindowRendererGone(windowKey, expectedRendererId),
    waitForOwnershipSettled: () => ownership.waitForOwnershipSettled(),
    waitUntilWindowReady: (windowKey, timeoutMs) =>
      typeof runtime.hasLayoutSubscription === 'function' &&
      typeof runtime.onLayoutSubscriptionReady === 'function'
        ? waitUntilDesktopWindowReady(runtime, windowKey, timeoutMs)
        : Promise.resolve(appWindowByKey(windowKey) !== null),
    deliverLateHeldInput: (ptyId, segments, allowedWorkspaces) => {
      const ws = ownership.workspaceOfPty(ptyId)
      if (!ws || !allowedWorkspaces.has(ws)) {
        settleHeldPtyInput(segments, false)
        return
      }
      const ownerKey = ownership.groups.ownerOfPty(ptyId) ?? MAIN_WINDOW_KEY
      if (!movePtyToOwnerKey(ptyId, ownerKey, segments)) {
        settleHeldPtyInput(segments, false)
      }
    },
    acceptReleaseDrafts: (windowKey, request) =>
      ownership.draftHandoff.acceptReleaseDrafts(windowKey, request),
    confirmDraftAdoption: (windowKey, entries) =>
      ownership.draftHandoff.confirmDraftAdoption(windowKey, entries),
    queryOrCancelRelease: (windowKey, transferId, cancelIfStuck) =>
      ownership.draftHandoff.queryOrCancelRelease(windowKey, transferId, cancelIfStuck),
    queryPendingViewStateHandoffs: (windowKey, docGeneration, tabs) =>
      ownership.viewStateHandoff.queryPending(windowKey, docGeneration, tabs),
    settleViewStateHandoff: (windowKey, docGeneration, settlement) => {
      ownership.viewStateHandoff.settle(windowKey, docGeneration, settlement)
    },
    clearStaleViewStateDocument: (windowKey, currentDoc) =>
      ownership.viewStateHandoff.clearStaleDocument(windowKey, currentDoc),
    restoredWindow: (windowKey) => {
      const restored = ownership.getRestoredWindowRecord(windowKey)
      if (!restored) {
        return undefined
      }
      return {
        kind: restored.kind,
        payload: restored.payload,
        title: ownership.describeClaimsTitle(restored.payload.claims)
      }
    },
    hasLayoutSubscription: (windowKey) => runtime.hasLayoutSubscription(windowKey),
    describeClaimsTitle: (claims) => ownership.describeClaimsTitle(claims)
  }
}
