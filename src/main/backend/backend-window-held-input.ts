import type { BackendWindowHostAction } from '../../shared/backend/backend-window-host-contract'
import type { HeldPtyInputSegment } from '../../shared/window-ownership/window-ownership-contracts'
import type { MainHeldPtyInputSegment } from '../ipc/pty/delivery/pty-window-holder-bridge'

export function createHeldInputRehydrator(send: (action: BackendWindowHostAction) => void) {
  return (rendererId: number, segs: readonly HeldPtyInputSegment[]): MainHeldPtyInputSegment[] =>
    segs.map((seg) => {
      const { ackId } = seg
      if (!ackId) {
        return seg
      }
      let done = false
      const onSettled = (accepted: boolean): void => {
        if (!done) {
          done = true
          send({ type: 'heldInputSettled', rendererId, ackId, accepted })
        }
      }
      return { ...seg, onSettled }
    })
}
