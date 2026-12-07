import type { IpcMainInvokeEvent } from 'electron'
import { windowSenderTrustRegistry } from '../registry/window-sender-trust-registry'

export function setTrustedClipboardRendererWebContentsId(_webContentsId: number | null): void {}

export function isTrustedClipboardSender(event: IpcMainInvokeEvent): boolean {
  return windowSenderTrustRegistry.hasWindowSenderCapability(event, 'clipboard')
}

export function assertTrustedClipboardSender(event: IpcMainInvokeEvent): void {
  if (!isTrustedClipboardSender(event)) {
    throw new Error('Unauthorized clipboard IPC sender')
  }
}

export function assertTrustedClipboardTextSender(event: IpcMainInvokeEvent): void {
  // Dashboard popouts need text clipboard authority only; never extend it to images, files or remote operations.
  if (
    !isTrustedClipboardSender(event) &&
    !windowSenderTrustRegistry.hasWindowSenderCapability(event, 'dashboard-popout')
  ) {
    throw new Error('Unauthorized clipboard IPC sender')
  }
}
