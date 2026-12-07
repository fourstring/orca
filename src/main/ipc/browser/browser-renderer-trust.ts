import { windowSenderTrustRegistry } from '../../window/registry/window-sender-trust-registry'

export function setTrustedBrowserRendererWebContentsId(_webContentsId: number | null): void {}

export function isTrustedBrowserRenderer(sender: Electron.WebContents): boolean {
  return windowSenderTrustRegistry.hasSenderCapability(sender, 'browser-host')
}
