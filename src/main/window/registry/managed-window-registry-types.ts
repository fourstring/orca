import type { BrowserWindow, WebContents } from 'electron'
import type {
  DetachedSurfaceKind,
  OrcaWindowId,
  WindowRole,
  WindowSlotKey
} from '../../../shared/multi-window/window-descriptor-types'

export type ManagedFrameLike = {
  readonly frameToken?: string | null
}

export type ManagedDidFailLoadListener = (
  event: unknown,
  errorCode: number,
  errorDescription: string,
  validatedURL: string,
  isMainFrame?: boolean
) => void

export type ManagedWebContentsLike = {
  readonly id: number
  readonly mainFrame?: ManagedFrameLike | null
  isDestroyed: () => boolean
  send: (channel: string, ...args: unknown[]) => void
  reload: () => void
  on(event: 'did-navigate', listener: () => void): unknown
  on(event: 'dom-ready', listener: () => void): unknown
  on(event: 'did-fail-load', listener: ManagedDidFailLoadListener): unknown
  on(event: 'render-process-gone', listener: () => void): unknown
  on(event: 'destroyed', listener: () => void): unknown
  removeListener(event: 'did-navigate', listener: () => void): unknown
  removeListener(event: 'dom-ready', listener: () => void): unknown
  removeListener(event: 'did-fail-load', listener: ManagedDidFailLoadListener): unknown
  removeListener(event: 'render-process-gone', listener: () => void): unknown
  removeListener(event: 'destroyed', listener: () => void): unknown
}

export type ManagedBrowserWindowLike = {
  readonly id: number
  readonly webContents: ManagedWebContentsLike
  isDestroyed: () => boolean
  isFocused: () => boolean
  on(event: 'closed', listener: () => void): unknown
  removeListener(event: 'closed', listener: () => void): unknown
}

export type ManagedSenderIdentity = Pick<WebContents, 'id'> & {
  isDestroyed?: () => boolean
}

export type ManagedWindowRecord<TWindow extends ManagedBrowserWindowLike = BrowserWindow> = {
  readonly windowId: OrcaWindowId
  readonly browserWindowId: number
  readonly webContentsId: number
  readonly role: WindowRole
  readonly slotKey: WindowSlotKey
  readonly surfaceKind: DetachedSurfaceKind | null
  readonly window: TWindow
  readonly webContents: TWindow['webContents']
  readonly mainFrameToken: string | null
}

export type WindowGoneEvent = {
  readonly windowId: OrcaWindowId
  readonly slotKey: WindowSlotKey
  readonly webContentsId: number
  readonly role: WindowRole
}

export type FrameTokenRotatedEvent = {
  readonly windowId: OrcaWindowId
  readonly slotKey: WindowSlotKey
  readonly webContentsId: number
  readonly previousFrameToken: string | null
  readonly nextFrameToken: string | null
}
