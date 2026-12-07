import { ipcMain } from 'electron'
import type {
  RendererCheckpointStage,
  RendererShutdownCapture,
  RendererShutdownCheckpointService,
  ShutdownCheckpointResult
} from '../core-desktop/renderer-shutdown-checkpoint-service'
import { authorizePrimaryOwnerSender } from '../window/registry/window-sender-trust-registry'

export function registerRendererShutdownCheckpointHandler(
  checkpoints: RendererShutdownCheckpointService
): void {
  // beforeunload cannot await; sync reply confirms staging while navigation paths separately join durability.
  let pendingCheckpoint: Promise<ShutdownCheckpointResult> = Promise.resolve({ ok: true })

  ipcMain.on('app:stage-before-unload-sync', (event, args: RendererShutdownCapture) => {
    const decision = authorizePrimaryOwnerSender(event, 'app:stage-before-unload-sync')
    let staged: RendererCheckpointStage['staged']
    if (decision.ok) {
      const result = checkpoints.stage(args)
      pendingCheckpoint = result.durable
      staged = result.staged
    } else {
      staged = { ok: false, error: decision.code }
    }
    event.returnValue = staged
  })

  ipcMain.handle(
    'app:await-before-unload-checkpoint',
    (): Promise<ShutdownCheckpointResult> => pendingCheckpoint
  )
}
