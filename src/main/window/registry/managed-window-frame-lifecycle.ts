import type {
  ManagedBrowserWindowLike,
  ManagedDidFailLoadListener,
  ManagedSenderIdentity,
  ManagedWebContentsLike,
  ManagedWindowRecord
} from './managed-window-registry-types'
import { readFrameToken } from './window-sender-trust-types'

export type InternalManagedWindowRecord<TWindow extends ManagedBrowserWindowLike> = Omit<
  ManagedWindowRecord<TWindow>,
  'mainFrameToken'
> & {
  mainFrameToken: string | null
  crashedFrameToken: string | null
  renderProcessGone: boolean
  unregistered: boolean
  detachListeners: () => void
}

export function isLiveManagedSenderIdentity(sender: ManagedSenderIdentity): boolean {
  try {
    return typeof sender.isDestroyed === 'function' && !sender.isDestroyed()
  } catch {
    return false
  }
}

export function readManagedMainFrameToken(webContents: ManagedWebContentsLike): string | null {
  try {
    return webContents.isDestroyed() ? null : readFrameToken(webContents.mainFrame)
  } catch {
    return null
  }
}

export function reconcileManagedRecordFrameToken<TWindow extends ManagedBrowserWindowLike>(
  record: InternalManagedWindowRecord<TWindow>,
  onRotateFrameToken: (nextFrameToken: string | null) => void
): string | null {
  const liveToken = readManagedMainFrameToken(record.webContents)
  if (record.renderProcessGone) {
    if (liveToken === null || liveToken === record.crashedFrameToken) {
      return null
    }
    record.renderProcessGone = false
    record.crashedFrameToken = null
  }
  onRotateFrameToken(liveToken)
  return record.mainFrameToken
}

export function bindManagedWindowLifecycleListeners<
  TWindow extends ManagedBrowserWindowLike
>(args: {
  record: InternalManagedWindowRecord<TWindow>
  isCurrentRecord: () => boolean
  onRotateFrameToken: (nextFrameToken: string | null) => void
  onGone: () => void
}): () => void {
  const { record, isCurrentRecord, onRotateFrameToken, onGone } = args
  const { window, webContents } = record

  const reconcileMainFrame = (): void => {
    if (isCurrentRecord()) {
      record.renderProcessGone = false
      record.crashedFrameToken = null
      onRotateFrameToken(readManagedMainFrameToken(webContents))
    }
  }
  const onDidFailLoad: ManagedDidFailLoadListener = (_event, _code, _desc, _url, isMainFrame) => {
    if (isMainFrame !== false) {
      reconcileMainFrame()
    }
  }
  const onRenderProcessGone = (): void => {
    if (isCurrentRecord()) {
      record.renderProcessGone = true
      record.crashedFrameToken = record.mainFrameToken ?? readManagedMainFrameToken(webContents)
      onRotateFrameToken(null)
    }
  }

  webContents.on('did-navigate', reconcileMainFrame)
  webContents.on('dom-ready', reconcileMainFrame)
  webContents.on('did-fail-load', onDidFailLoad)
  webContents.on('render-process-gone', onRenderProcessGone)
  webContents.on('destroyed', onGone)
  window.on('closed', onGone)

  return () => {
    webContents.removeListener('did-navigate', reconcileMainFrame)
    webContents.removeListener('dom-ready', reconcileMainFrame)
    webContents.removeListener('did-fail-load', onDidFailLoad)
    webContents.removeListener('render-process-gone', onRenderProcessGone)
    webContents.removeListener('destroyed', onGone)
    window.removeListener('closed', onGone)
  }
}
