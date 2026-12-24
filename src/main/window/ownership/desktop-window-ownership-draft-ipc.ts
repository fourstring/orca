import type { ipcMain } from 'electron'
import {
  AcceptReleaseDraftsRequestSchema,
  ConfirmDraftAdoptionEntriesSchema,
  ConfirmDraftAdoptionResultSchema,
  QueryOrCancelReleaseRequestSchema,
  ReleaseHoldQueryResultSchema,
  type BackendWindowHostCoreCall
} from '../../../shared/backend/backend-window-host-contract'
import type {
  AcceptReleaseDraftsResult,
  ConfirmDraftAdoptionResult,
  ReleaseHoldQueryResult
} from '../../../shared/window-ownership/window-ownership-contracts'
import { windowOfSender } from '../app-window-registry'
import type { DesktopWindowOwnershipCore } from './desktop-window-ownership-core'
import { registerViewStateHandoffOwnershipIpc } from './desktop-window-ownership-view-state-ipc'

export function parseAcceptReleaseDraftsResult(raw: unknown): AcceptReleaseDraftsResult {
  if (typeof raw === 'object' && raw !== null && 'ok' in raw) {
    if (raw.ok === true) {
      return { ok: true }
    }
    if ('reason' in raw && typeof raw.reason === 'string') {
      return { ok: false, reason: raw.reason }
    }
    return { ok: false, reason: 'backend_rejected' }
  }
  return { ok: false, reason: 'backend_invalid_reply' }
}

export function parseConfirmDraftAdoptionResult(raw: unknown): ConfirmDraftAdoptionResult {
  const parsed = ConfirmDraftAdoptionResultSchema.safeParse(raw)
  return parsed.success ? parsed.data : { ok: false, reason: 'backend_invalid_reply' }
}

export function parseReleaseHoldQueryResult(raw: unknown): ReleaseHoldQueryResult {
  const parsed = ReleaseHoldQueryResultSchema.safeParse(raw)
  return parsed.success ? parsed.data : { status: 'unconfirmed' }
}

export type DesktopWindowOwnershipIpcCore = Pick<
  DesktopWindowOwnershipCore,
  | 'resolveWindowRoute'
  | 'listExplicitOpenWindows'
  | 'commitExplicitOpenFile'
  | 'waitExplicitOpenTargetPublished'
  | 'windowRouteLifetime'
  | 'ownerOf'
  | 'isWindowClosing'
  | 'waitForOwnershipSettled'
  | 'waitUntilWindowReady'
  | 'claimsSnapshot'
  | 'listOtherWindowTabs'
  | 'deliverLateHeldInput'
  | 'acceptReleaseDrafts'
  | 'confirmDraftAdoption'
  | 'queryOrCancelRelease'
  | 'queryPendingViewStateHandoffs'
  | 'settleViewStateHandoff'
>

export function registerDraftHandoffOwnershipIpc(params: {
  readonly bindHandler: <T extends Parameters<typeof ipcMain.handle>[1]>(
    channel: string,
    handler: T
  ) => void
  readonly assertFullTrust: (channel: string, sender: Electron.WebContents) => void
  readonly core: Pick<
    DesktopWindowOwnershipCore,
    | 'acceptReleaseDrafts'
    | 'confirmDraftAdoption'
    | 'queryOrCancelRelease'
    | 'queryPendingViewStateHandoffs'
    | 'settleViewStateHandoff'
  >
  readonly pendingReleaseWebContentsId: (transferId: string) => number | undefined
}): void {
  const { bindHandler, assertFullTrust, core, pendingReleaseWebContentsId } = params
  registerViewStateHandoffOwnershipIpc({ bindHandler, assertFullTrust, core })
  bindHandler(
    'ownership:acceptReleaseDrafts',
    async (event, rawRequest: unknown): Promise<AcceptReleaseDraftsResult> => {
      assertFullTrust('ownership:acceptReleaseDrafts', event.sender)
      if (event.senderFrame !== event.sender.mainFrame) {
        return { ok: false, reason: 'unauthorized' }
      }
      const parsed = AcceptReleaseDraftsRequestSchema.safeParse(rawRequest)
      if (!parsed.success) {
        return { ok: false, reason: 'invalid_request' }
      }
      if (pendingReleaseWebContentsId(parsed.data.transferId) !== event.sender.id) {
        return { ok: false, reason: 'release_not_active' }
      }
      const senderWindow = windowOfSender(event.sender)
      if (!senderWindow || !core.acceptReleaseDrafts) {
        return { ok: false, reason: 'unsupported' }
      }
      return await core.acceptReleaseDrafts(senderWindow.windowKey, parsed.data)
    }
  )

  bindHandler(
    'ownership:confirmDraftAdoption',
    async (event, rawEntries: unknown): Promise<ConfirmDraftAdoptionResult> => {
      assertFullTrust('ownership:confirmDraftAdoption', event.sender)
      if (event.senderFrame !== event.sender.mainFrame) {
        return { ok: false, reason: 'unauthorized' }
      }
      const parsed = ConfirmDraftAdoptionEntriesSchema.safeParse(rawEntries)
      if (!parsed.success) {
        return { ok: false, reason: 'invalid_request' }
      }
      if (parsed.data.length === 0) {
        return { ok: true, confirmedTokens: [] }
      }
      const senderWindow = windowOfSender(event.sender)
      if (!senderWindow || !core.confirmDraftAdoption) {
        return { ok: false, reason: 'unsupported' }
      }
      return await core.confirmDraftAdoption(senderWindow.windowKey, parsed.data)
    }
  )

  bindHandler(
    'ownership:queryOrCancelRelease',
    async (event, rawRequest: unknown): Promise<ReleaseHoldQueryResult> => {
      assertFullTrust('ownership:queryOrCancelRelease', event.sender)
      if (event.senderFrame !== event.sender.mainFrame) {
        return { status: 'aborted' }
      }
      const parsed = QueryOrCancelReleaseRequestSchema.safeParse(rawRequest)
      if (!parsed.success) {
        return { status: 'aborted' }
      }
      const senderWindow = windowOfSender(event.sender)
      if (!senderWindow || !core.queryOrCancelRelease) {
        return { status: 'aborted' }
      }
      return await core.queryOrCancelRelease(
        senderWindow.windowKey,
        parsed.data.transferId,
        parsed.data.cancelIfStuck
      )
    }
  )
}
export function createGuardedUnclaimedCloser(deps: {
  readonly canClose: (windowKey: string) => Promise<boolean>
  readonly destroyNow: (windowKey: string, webContentsId: number) => void
}) {
  const autoClosingKeys = new Set<string>()
  return (windowKey: string, webContentsId: number): void => {
    if (autoClosingKeys.has(windowKey)) {
      return
    }
    autoClosingKeys.add(windowKey)
    void deps
      .canClose(windowKey)
      .then(
        (allowed) => {
          if (allowed) {
            deps.destroyNow(windowKey, webContentsId)
          }
        },
        () => {}
      )
      .finally(() => {
        autoClosingKeys.delete(windowKey)
      })
  }
}

export function createBackendDraftHandoffBridge(
  invoke: (call: BackendWindowHostCoreCall) => Promise<unknown>,
  isDisposed: () => boolean
): Pick<
  DesktopWindowOwnershipCore,
  'acceptReleaseDrafts' | 'confirmDraftAdoption' | 'queryOrCancelRelease'
> {
  return {
    acceptReleaseDrafts: async (windowKey, request) => {
      if (isDisposed()) {
        return { ok: false, reason: 'backend_disposed' }
      }
      try {
        return parseAcceptReleaseDraftsResult(
          await invoke({
            call: 'acceptReleaseDrafts',
            args: {
              windowKey,
              transferId: request.transferId,
              entries: request.entries.map((entry) => ({ ...entry, tabIds: [...entry.tabIds] }))
            }
          })
        )
      } catch {
        return { ok: false, reason: 'backend_unavailable' }
      }
    },
    confirmDraftAdoption: async (windowKey, entries) => {
      if (isDisposed()) {
        return { ok: false, reason: 'backend_disposed' }
      }
      if (entries.length === 0) {
        return { ok: true, confirmedTokens: [] }
      }
      try {
        return parseConfirmDraftAdoptionResult(
          await invoke({
            call: 'confirmDraftAdoption',
            args: { windowKey, entries: [...entries] }
          })
        )
      } catch {
        return { ok: false, reason: 'backend_unavailable' }
      }
    },
    queryOrCancelRelease: async (windowKey, transferId, cancelIfStuck) => {
      if (isDisposed()) {
        return { status: 'unconfirmed' }
      }
      try {
        return parseReleaseHoldQueryResult(
          await invoke({
            call: 'queryOrCancelRelease',
            args: {
              windowKey,
              transferId,
              ...(cancelIfStuck !== undefined ? { cancelIfStuck } : {})
            }
          })
        )
      } catch (error) {
        if (cancelIfStuck) {
          return { status: 'unconfirmed' }
        }
        throw error
      }
    }
  }
}
