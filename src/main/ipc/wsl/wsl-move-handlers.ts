/**
 * IPC for a WSL move: the move itself (preview, start, cancel), the renderer half of a committed
 * move's desktop rewrite, and bringing a moved project back to this computer. Every channel answers
 * empty / refuses while the internal WSL hosts gate is closed, before it touches anything.
 */
import { ipcMain, type WebContents } from 'electron'
import type {
  WslMovePendingRendererRewrite,
  WslMoveRecordStoreRewrittenResult
} from '../../../shared/wsl-move/wsl-move-renderer-rewrite-types'
import type {
  WslMovePreview,
  WslMoveRefusal,
  WslMoveResult,
  WslMoveUnfinished
} from '../../../shared/wsl-move/wsl-move-driver-types'
import { parseWslMoveRequest } from '../../../shared/wsl-move/wsl-move-request'
import type { WslMoveUseLocallyResult } from '../../../shared/wsl-move/wsl-moved-project'
import {
  listPendingWslMoveRendererRewrites,
  recordWslMoveRendererStoreRewritten
} from '../../persistence/moving-wsl-projects/desktop-state/wsl-move-desktop-rewrite'
import {
  cancelWslMove,
  isAnyWslMoveRunning
} from '../../persistence/moving-wsl-projects/orchestration/wsl-move-running-moves'
import { moveProjectsToWslHost } from '../../persistence/moving-wsl-projects/wsl-move-driver'
import { previewWslMove } from '../../persistence/moving-wsl-projects/execution/wsl-move-driver-preview'
import type { WslMoveDriverDeps } from '../../persistence/moving-wsl-projects/execution/wsl-move-driver-ports'
import { listUnfinishedWslMoves } from '../../persistence/moving-wsl-projects/desktop-state/wsl-move-host-automations-rewrite'
import { runTrackedWslMove } from '../../telemetry/wsl-move-telemetry'
import { runTrackedWslMoveUndo } from '../../telemetry/wsl-move-undo-telemetry'

import {
  wslHostsAcceptNewWork,
  wslHostsGateOpen,
  wslHostsOptedIn,
  wslHostsServing
} from '../../wsl/host-lifecycle/wsl-host-gate'

type WslHostsSetting = Parameters<typeof wslHostsOptedIn>[0]
import type { WslMoveUndoPorts } from './wsl-move-undo-wiring'
import { releaseWslMovedProjectHere } from './wsl-move-release-here'

export const WSL_MOVE_HANDLER_CHANNELS = [
  'wslMove:listPendingRendererRewrites',
  'wslMove:recordStoreRewritten',
  'wslMove:preview',
  'wslMove:start',
  'wslMove:cancel',
  'wslMove:listUnfinished',
  'wslMove:isRunning',
  'wslMove:useProjectHereAgain'
] as const

export type WslMoveRendererEvent = {
  readonly sender?: Pick<WebContents, 'id' | 'session'> & {
    readonly mainFrame?: unknown
    isDestroyed?: () => boolean
    getType?: () => string
  }
  readonly senderFrame?: unknown
}

export function registerWslMoveHandlers(
  getUserDataPath: () => string,
  /** The renderer stores live in the main window's storage; another window's copy is not them. */
  assertMainWindowRenderer: (event: WslMoveRendererEvent, channel: string) => void,
  /** Built per call, only once the gate is open. */
  driverDeps?: () => WslMoveDriverDeps,
  /** Undo's reach into the host; absent, there is no host to stop. */
  undoPorts: () => WslMoveUndoPorts = () => ({ stopHostCopies: async () => 'stopped' }),
  /** The user's settings: the WSL hosts setting governs new moves; with it off, moved projects keep serving. */
  readSettings: () => WslHostsSetting = () => ({ experimentalWslHosts: true })
): void {
  for (const channel of WSL_MOVE_HANDLER_CHANNELS) {
    ipcMain.removeHandler(channel)
  }
  ipcMain.handle('wslMove:listPendingRendererRewrites', (): WslMovePendingRendererRewrite[] =>
    listPendingWslMoveRendererRewrites(getUserDataPath())
  )
  ipcMain.handle(
    'wslMove:recordStoreRewritten',
    (event: WslMoveRendererEvent, request: unknown): WslMoveRecordStoreRewrittenResult => {
      assertMainWindowRenderer(event, 'wslMove:recordStoreRewritten')
      const sender = event.sender
      if (!sender) {
        return { recorded: false, reason: 'not-main-window' }
      }
      // Renderer input: anything but two strings is an unknown store.
      if (
        typeof request !== 'object' ||
        request === null ||
        !('migrationId' in request) ||
        !('storeId' in request) ||
        typeof request.migrationId !== 'string' ||
        typeof request.storeId !== 'string'
      ) {
        return { recorded: false, reason: 'unknown-store' }
      }
      return recordWslMoveRendererStoreRewritten(
        getUserDataPath(),
        { migrationId: request.migrationId, storeId: request.storeId },
        () => sender.session.flushStorageData()
      )
    }
  )
  registerWslMoveDriverHandlers(getUserDataPath, assertMainWindowRenderer, driverDeps, readSettings)
  registerWslMoveUseHereHandler(getUserDataPath, assertMainWindowRenderer, undoPorts)
}

function registerWslMoveDriverHandlers(
  getUserDataPath: () => string,
  assertMainWindowRenderer: (event: WslMoveRendererEvent, channel: string) => void,
  driverDeps: (() => WslMoveDriverDeps) | undefined,
  readSettings: () => WslHostsSetting
): void {
  // Gate first: with it closed, no dependency is built and nothing is read. A new move also needs
  // no block learned this run; cancelling a running one never does.
  const refuseUnlessOpen = (gate: () => boolean = wslHostsAcceptNewWork): WslMoveRefusal | null =>
    gate() && driverDeps ? null : { outcome: 'refused', code: 'wsl_move_unavailable' }
  // A new move is new work: with the setting off it is refused, as serve-only refuses it.
  const refuseNewMove = (): WslMoveRefusal | null =>
    refuseUnlessOpen() ??
    (wslHostsOptedIn(readSettings())
      ? null
      : { outcome: 'refused', code: 'wsl_move_unavailable', detail: 'wsl-hosts-off' })
  ipcMain.handle(
    'wslMove:preview',
    async (event: WslMoveRendererEvent, request: unknown): Promise<WslMovePreview> => {
      assertMainWindowRenderer(event, 'wslMove:preview')
      const parsed = parseWslMoveRequest(request)
      return (
        refuseNewMove() ??
        (parsed && driverDeps ? previewWslMove(driverDeps(), parsed) : invalidRequest())
      )
    }
  )
  ipcMain.handle(
    'wslMove:start',
    async (event: WslMoveRendererEvent, request: unknown): Promise<WslMoveResult> => {
      assertMainWindowRenderer(event, 'wslMove:start')
      const parsed = parseWslMoveRequest(request)
      return (
        refuseNewMove() ??
        (parsed && driverDeps
          ? runTrackedWslMove(driverDeps(), (deps) => moveProjectsToWslHost(deps, parsed))
          : invalidRequest())
      )
    }
  )
  ipcMain.handle('wslMove:listUnfinished', (): WslMoveUnfinished[] =>
    wslHostsServing() ? listUnfinishedWslMoves(getUserDataPath()) : []
  )
  // The quit prompt's question; a quit now loses the run, which the next launch undoes.
  ipcMain.handle('wslMove:isRunning', (): boolean => wslHostsGateOpen() && isAnyWslMoveRunning())
  ipcMain.handle('wslMove:cancel', (event: WslMoveRendererEvent, distro: unknown): boolean => {
    assertMainWindowRenderer(event, 'wslMove:cancel')
    return (
      refuseUnlessOpen(wslHostsGateOpen) === null &&
      typeof distro === 'string' &&
      cancelWslMove(distro)
    )
  })
}

function invalidRequest(): WslMoveRefusal {
  return { outcome: 'refused', code: 'wsl_move_unavailable', detail: 'invalid-request' }
}

function registerWslMoveUseHereHandler(
  getUserDataPath: () => string,
  assertMainWindowRenderer: (event: WslMoveRendererEvent, channel: string) => void,
  createUndoPorts: () => WslMoveUndoPorts
): void {
  ipcMain.handle(
    'wslMove:useProjectHereAgain',
    async (event: WslMoveRendererEvent, request: unknown): Promise<WslMoveUseLocallyResult> => {
      assertMainWindowRenderer(event, 'wslMove:useProjectHereAgain')
      // Gate first: with it closed, nothing is read. Serve-only keeps the way back.
      if (!wslHostsServing()) {
        return { released: false, reason: 'gated-off' }
      }
      if (
        typeof request !== 'object' ||
        request === null ||
        !('kind' in request) ||
        !('id' in request) ||
        typeof request.id !== 'string' ||
        (request.kind !== 'repo' && request.kind !== 'folder')
      ) {
        return { released: false, reason: 'not-moved' }
      }
      const ref =
        request.kind === 'repo' ? { repoId: request.id } : { folderWorkspaceId: request.id }
      const unsavedWorkspaceIds =
        'unsavedWorkspaceIds' in request && Array.isArray(request.unsavedWorkspaceIds)
          ? request.unsavedWorkspaceIds.filter((id): id is string => typeof id === 'string')
          : []
      return runTrackedWslMoveUndo(
        () => performance.now(),
        () =>
          releaseWslMovedProjectHere(getUserDataPath(), ref, unsavedWorkspaceIds, createUndoPorts)
      )
    }
  )
}
