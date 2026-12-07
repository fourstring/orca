import { EventEmitter } from 'node:events'
import type { BrowserWindow } from 'electron'
import {
  windowRegistry,
  type ManagedBrowserWindowLike,
  type ManagedFrameLike,
  type ManagedWebContentsLike,
  type ManagedWindowRegistry
} from '../managed-window-registry'

export type TestManagedWebContents = ManagedWebContentsLike & {
  mainFrame: ManagedFrameLike | null
  destroyed: boolean
  getType: (this: unknown) => string
  getURL: (this: unknown) => string
  emitContentsEvent: (event: string, ...args: unknown[]) => void
  rotateMainFrame: (nextToken: string) => void
}

export type TestManagedWindow = ManagedBrowserWindowLike & {
  readonly webContents: TestManagedWebContents
  destroyed: boolean
  focused: boolean
  emitWindowEvent: (event: string, ...args: unknown[]) => void
}

export function createTestManagedWindow(init: {
  browserWindowId: number
  webContentsId: number
  frameToken: string
}): TestManagedWindow {
  const contentsEmitter = new EventEmitter()
  const windowEmitter = new EventEmitter()

  const assertWebContentsReceiver = (receiver: unknown): void => {
    if (receiver !== webContents) {
      throw new TypeError('Illegal invocation: unbound WebContents method')
    }
  }

  const assertWindowReceiver = (receiver: unknown): void => {
    if (receiver !== window) {
      throw new TypeError('Illegal invocation: unbound BrowserWindow method')
    }
  }

  const webContents: TestManagedWebContents = {
    id: init.webContentsId,
    mainFrame: { frameToken: init.frameToken },
    destroyed: false,
    getType(this: unknown): string {
      assertWebContentsReceiver(this)
      return 'window'
    },
    getURL(this: unknown): string {
      assertWebContentsReceiver(this)
      return 'file:///orca/index.html'
    },
    isDestroyed(this: unknown): boolean {
      assertWebContentsReceiver(this)
      return webContents.destroyed
    },
    send(this: unknown): void {
      assertWebContentsReceiver(this)
    },
    reload(this: unknown): void {
      assertWebContentsReceiver(this)
    },
    on(this: unknown, event: string, listener: (...args: any[]) => void) {
      assertWebContentsReceiver(this)
      contentsEmitter.on(event, listener)
      return webContents
    },
    removeListener(this: unknown, event: string, listener: (...args: any[]) => void) {
      assertWebContentsReceiver(this)
      contentsEmitter.removeListener(event, listener)
      return webContents
    },
    emitContentsEvent: (event: string, ...args: unknown[]) => {
      contentsEmitter.emit(event, ...args)
    },
    rotateMainFrame: (nextToken: string) => {
      webContents.mainFrame = { frameToken: nextToken }
      contentsEmitter.emit('did-navigate')
    }
  }

  const window: TestManagedWindow = {
    id: init.browserWindowId,
    webContents,
    destroyed: false,
    focused: false,
    isDestroyed(this: unknown): boolean {
      assertWindowReceiver(this)
      return window.destroyed
    },
    isFocused(this: unknown): boolean {
      assertWindowReceiver(this)
      return window.focused
    },
    on(this: unknown, event: string, listener: () => void) {
      assertWindowReceiver(this)
      windowEmitter.on(event, listener)
      return window
    },
    removeListener(this: unknown, event: string, listener: () => void) {
      assertWindowReceiver(this)
      windowEmitter.removeListener(event, listener)
      return window
    },
    emitWindowEvent: (event: string, ...args: unknown[]) => {
      windowEmitter.emit(event, ...args)
    }
  }

  return window
}

export function registerTestPrimaryWindow(options?: {
  browserWindowId?: number
  webContentsId?: number
  frameToken?: string
  registry?: ManagedWindowRegistry
}): {
  window: TestManagedWindow
  event: {
    sender: TestManagedWebContents
    senderFrame: ManagedFrameLike | null
  }
  unregister: () => void
} {
  const window = createTestManagedWindow({
    browserWindowId: options?.browserWindowId ?? 1,
    webContentsId: options?.webContentsId ?? 7,
    frameToken: options?.frameToken ?? 'frame-primary-test'
  })
  const targetRegistry = options?.registry ?? windowRegistry
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: TestManagedWindow implements every ManagedBrowserWindowLike member read by ManagedWindowRegistry.
  const browserWindow = window as unknown as BrowserWindow
  const unregister = targetRegistry.registerWindow({
    windowId: 'win_primary',
    role: 'primary',
    slotKey: 'primary',
    surfaceKind: null,
    window: browserWindow
  })
  return {
    window,
    event: {
      sender: window.webContents,
      senderFrame: window.webContents.mainFrame
    },
    unregister
  }
}
