import { ipcRenderer } from 'electron'
import { subscribeToIpc } from '../subscribe-to-ipc'
import type { BotOpenRequest } from '../../../shared/window-ownership/bot-open-request'
import type {
  WindowOwnershipSnapshot,
  WindowWorkspaceRef
} from '../../../shared/window-ownership/window-claims'
import {
  readWindowKeyArgument,
  readWindowKindArgument
} from '../../../shared/window-ownership/window-identity-arguments'
import {
  OWNERSHIP_CREATED_ELSEWHERE_CHANNEL,
  OWNERSHIP_HELD_INPUT_SETTLED_CHANNEL,
  OWNERSHIP_LAUNCH_AGENT_CHANNEL,
  OWNERSHIP_LAUNCH_AGENT_RESULT_CHANNEL,
  OWNERSHIP_QUERY_VIEW_STATE_HANDOFFS_CHANNEL,
  OWNERSHIP_SETTLE_VIEW_STATE_HANDOFF_CHANNEL,
  OWNERSHIP_VIEW_STATE_HANDOFF_CHANNEL,
  type OwnershipAgentLaunchRequest,
  type OwnershipCreatedElsewhereNotice,
  type OwnershipHeldInputSettledNotice,
  type OwnershipMoveFailedNotice,
  type OwnershipMovedNotice,
  type OwnershipReleaseRequest,
  type OwnershipReleaseSettledNotice,
  type TabViewStateHandoffV1
} from '../../../shared/window-ownership/window-ownership-contracts'
import type { WindowOwnershipApi } from './ownership-api'
import { windowNoteReservations, windowRequests } from './window-request-bridge'

export const ownershipApi: WindowOwnershipApi = {
  requests: windowRequests,
  noteReservations: windowNoteReservations,
  listExplicitOpenFileWindows: (request) =>
    ipcRenderer.invoke('ownership:listExplicitOpenFileWindows', request),
  openFileInWindow: (request) => ipcRenderer.invoke('ownership:openFileInWindow', request),
  windowKey: readWindowKeyArgument(process.argv),
  windowKind: readWindowKindArgument(process.argv),
  get: () => ipcRenderer.invoke('ownership:get'),
  dropTarget: (x, y) => ipcRenderer.invoke('ownership:dropTarget', x, y),
  listOtherWindowTabs: () => ipcRenderer.invoke('ownership:listOtherWindowTabs'),
  onChanged: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: WindowOwnershipSnapshot): void =>
      callback(snapshot)
    return subscribeToIpc('ownership:changed', listener)
  },
  onMoved: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, notice: OwnershipMovedNotice): void =>
      callback(notice)
    return subscribeToIpc('ownership:moved', listener)
  },
  onMoveFailed: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, notice: OwnershipMoveFailedNotice): void =>
      callback(notice)
    return subscribeToIpc('ownership:moveFailed', listener)
  },
  onCreatedElsewhere: (callback) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      notice: OwnershipCreatedElsewhereNotice
    ): void => callback(notice)
    return subscribeToIpc(OWNERSHIP_CREATED_ELSEWHERE_CHANNEL, listener)
  },
  select: (workspace, options) => ipcRenderer.invoke('ownership:select', workspace, options),
  openBot: (request) => ipcRenderer.invoke('ownership:botOpen', request),
  onBotOpen: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, request: BotOpenRequest): void =>
      callback(request)
    return subscribeToIpc('ownership:botOpen', listener)
  },
  consumePendingBotOpen: () => ipcRenderer.invoke('ownership:consumePendingBotOpen'),
  onMoveRemoteFolderToNewWindow: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, ref: WindowWorkspaceRef): void =>
      callback(ref)
    return subscribeToIpc('ownership:moveRemoteFolderToNewWindow', listener)
  },
  launchAgent: (request) => ipcRenderer.invoke(OWNERSHIP_LAUNCH_AGENT_CHANNEL, request),
  onLaunchAgent: (callback) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      request: OwnershipAgentLaunchRequest
    ): void => callback(request)
    return subscribeToIpc(OWNERSHIP_LAUNCH_AGENT_CHANNEL, listener)
  },
  replyLaunchAgentResult: (ack) => {
    ipcRenderer.send(OWNERSHIP_LAUNCH_AGENT_RESULT_CHANNEL, ack)
  },
  onRelease: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, request: OwnershipReleaseRequest): void =>
      callback(request)
    const unsubscribe = subscribeToIpc('ownership:release', listener)
    ipcRenderer.send('ownership:closeGuardReady')
    return unsubscribe
  },
  onReleaseAborted: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, payload: { transferId: string }): void =>
      callback(payload)
    return subscribeToIpc('ownership:releaseAborted', listener)
  },
  onReleaseSettled: (callback) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      notice: OwnershipReleaseSettledNotice
    ): void => callback(notice)
    return subscribeToIpc('ownership:releaseSettled', listener)
  },
  onHeldInputSettled: (callback) => {
    const listener = (
      _event: Electron.IpcRendererEvent,
      notice: OwnershipHeldInputSettledNotice
    ): void => callback(notice)
    return subscribeToIpc(OWNERSHIP_HELD_INPUT_SETTLED_CHANNEL, listener)
  },
  replyReleased: (response) => {
    ipcRenderer.send('ownership:released', response)
  },
  acceptReleaseDrafts: (request) => ipcRenderer.invoke('ownership:acceptReleaseDrafts', request),
  confirmDraftAdoption: (entries) => ipcRenderer.invoke('ownership:confirmDraftAdoption', entries),
  queryOrCancelRelease: (request) => ipcRenderer.invoke('ownership:queryOrCancelRelease', request),
  onViewStateHandoff: (callback) => {
    const listener = (_event: Electron.IpcRendererEvent, handoff: TabViewStateHandoffV1): void =>
      callback(handoff)
    return subscribeToIpc(OWNERSHIP_VIEW_STATE_HANDOFF_CHANNEL, listener)
  },
  queryPendingViewStateHandoffs: (request) =>
    ipcRenderer.invoke(OWNERSHIP_QUERY_VIEW_STATE_HANDOFFS_CHANNEL, request),
  settleViewStateHandoff: (settlement) =>
    ipcRenderer.invoke(OWNERSHIP_SETTLE_VIEW_STATE_HANDOFF_CHANNEL, settlement)
}
