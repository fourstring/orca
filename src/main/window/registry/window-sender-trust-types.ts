import type { WindowTrustRejectionCode } from '../../../shared/multi-window/window-bus-protocol'
import type {
  WindowRole,
  WindowSlotKey
} from '../../../shared/multi-window/window-descriptor-types'
import type { ManagedSenderIdentity } from './managed-window-registry-types'

export const WINDOW_CAPABILITIES = [
  'primary-owner',
  'workbench-ui',
  'clipboard',
  'browser-host',
  'dashboard-popout'
] as const

export type WindowCapability = (typeof WINDOW_CAPABILITIES)[number]

export type WindowTrustDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: WindowTrustRejectionCode }

export type WindowTrustCheckOptions = {
  readonly capturedFrameToken?: string | null
}

export type WindowTrustSenderLike = {
  readonly id: number
  readonly mainFrame?: unknown
  isDestroyed?: () => boolean
  getType?: () => string
}

export type WindowTrustEventLike = {
  readonly sender?: WindowTrustSenderLike | null
  readonly senderFrame?: unknown
}

export type ManagedWindowTrustLookup = {
  fromSender: (sender: ManagedSenderIdentity) => {
    readonly role: WindowRole
    readonly slotKey: WindowSlotKey
    readonly mainFrameToken: string | null
  } | null
  slotOf: (sender: ManagedSenderIdentity) => WindowSlotKey | null
  reconcileMainFrameToken?: (sender: ManagedSenderIdentity) => string | null
}

export const ROLE_CAPABILITIES: Readonly<Record<WindowRole, ReadonlySet<WindowCapability>>> = {
  primary: new Set<WindowCapability>([
    'primary-owner',
    'workbench-ui',
    'clipboard',
    'browser-host'
  ]),
  'auxiliary-workbench': new Set<WindowCapability>(['workbench-ui', 'clipboard']),
  companion: new Set<WindowCapability>(['dashboard-popout'])
}

export const EMPTY_CAPABILITIES: ReadonlySet<WindowCapability> = new Set<WindowCapability>()

export class WindowTrustRejectionError extends Error {
  readonly code: WindowTrustRejectionCode
  readonly channelLabel: string

  constructor(channelLabel: string, code: WindowTrustRejectionCode) {
    super(`[multi-window-trust] Rejected ${channelLabel}: ${code}`)
    this.name = 'WindowTrustRejectionError'
    this.code = code
    this.channelLabel = channelLabel
  }
}

export function throwIfTrustRejected(channelLabel: string, decision: WindowTrustDecision): void {
  if (!decision.ok) {
    throw new WindowTrustRejectionError(channelLabel, decision.code)
  }
}

export function readSenderMainFrame(sender: { readonly mainFrame?: unknown }): unknown {
  try {
    return sender.mainFrame ?? null
  } catch {
    return null
  }
}

export function readFrameToken(frame: unknown): string | null {
  try {
    if (typeof frame !== 'object' || frame === null || !('frameToken' in frame)) {
      return null
    }
    const token = frame.frameToken
    return typeof token === 'string' && token.length > 0 ? token : null
  } catch {
    return null
  }
}

export function isLiveTopLevelWindowSender(
  sender: WindowTrustSenderLike | null | undefined
): sender is WindowTrustSenderLike {
  if (
    sender == null ||
    typeof sender.isDestroyed !== 'function' ||
    typeof sender.getType !== 'function'
  ) {
    return false
  }
  try {
    return !sender.isDestroyed() && sender.getType() === 'window'
  } catch {
    return false
  }
}
