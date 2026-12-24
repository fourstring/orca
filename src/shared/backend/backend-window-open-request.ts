import type { WindowClaim } from '../window-ownership/window-claims'
import type {
  WindowBoundsRect,
  WindowDropPoint
} from '../window-ownership/window-ownership-contracts'

export type BackendWindowOpenRequest = {
  readonly kind: 'project' | 'bot' | 'workspace' | 'tab'
  readonly windowKey: string
  readonly primaryClaim: WindowClaim
  readonly claims?: readonly WindowClaim[]
  readonly dropPoint?: WindowDropPoint
  readonly bounds?: WindowBoundsRect | null
}
