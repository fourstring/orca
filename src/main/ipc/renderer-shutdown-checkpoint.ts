import { ipcMain } from 'electron'
import { formatShutdownCheckpointFailureReason } from '../../shared/app-lifecycle/shutdown/renderer-shutdown-events'
import { withoutWindowAuxiliaryDecks } from '../../shared/workspace-layout/persistence/workspace-layout-beside'
import type { WorkspaceSessionState } from '../../shared/workspace-session/workspace-session-state-types'
import type {
  RendererCheckpointStage,
  RendererShutdownCapture,
  RendererShutdownCheckpointService,
  ShutdownCheckpointResult
} from '../core-desktop/renderer-shutdown-checkpoint-service'
import { authorizePrimaryOwnerSender } from '../window/registry/window-sender-trust-registry'

function entryHasAuxiliaryDecks(entry: unknown): entry is { state: WorkspaceSessionState } {
  return Boolean(
    entry &&
    typeof entry === 'object' &&
    'state' in entry &&
    entry.state &&
    typeof entry.state === 'object' &&
    Object.hasOwn(entry.state, 'auxiliaryEditorDecksBySlot')
  )
}

function sanitizePrimaryShutdownCapture(capture: RendererShutdownCapture): RendererShutdownCapture {
  if (!Array.isArray(capture?.sessions) || !capture.sessions.some(entryHasAuxiliaryDecks)) {
    return capture
  }
  return {
    ...capture,
    sessions: capture.sessions.map((entry) =>
      entryHasAuxiliaryDecks(entry)
        ? { ...entry, state: withoutWindowAuxiliaryDecks(entry.state) }
        : entry
    )
  }
}

export function registerRendererShutdownCheckpointHandler(
  checkpoints: RendererShutdownCheckpointService
): void {
  // beforeunload cannot await; sync reply confirms staging while navigation paths separately join durability.
  let pendingCheckpoint: Promise<ShutdownCheckpointResult> = Promise.resolve({ ok: true })

  ipcMain.on('app:stage-before-unload-sync', (event, args: RendererShutdownCapture) => {
    let staged: RendererCheckpointStage['staged'] = { ok: false, error: 'unexpected-failure' }
    try {
      const decision = authorizePrimaryOwnerSender(event, 'app:stage-before-unload-sync')
      if (decision.ok) {
        const result = checkpoints.stage(sanitizePrimaryShutdownCapture(args))
        pendingCheckpoint = result.durable
        staged = result.staged
      } else {
        staged = { ok: false, error: decision.code }
      }
    } catch (error) {
      staged = { ok: false, error: formatShutdownCheckpointFailureReason(error) }
    } finally {
      event.returnValue = staged
    }
  })

  ipcMain.handle(
    'app:await-before-unload-checkpoint',
    (): Promise<ShutdownCheckpointResult> => pendingCheckpoint
  )
}
