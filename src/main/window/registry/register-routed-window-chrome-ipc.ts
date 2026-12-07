import {
  ipcMain,
  Menu,
  type BrowserWindow,
  type IpcMainEvent,
  type IpcMainInvokeEvent
} from 'electron'
import { syncTrafficLightPosition } from '../main-window/main-window-visual-lifecycle'
import { windowRegistry, type ManagedWindowRecord } from './managed-window-registry'
import { installAuxiliaryContentWidthHandler } from './window-bounds-tracker'
import {
  authorizeWorkbenchSender,
  isLiveTopLevelWindowSender,
  readSenderMainFrame
} from './window-sender-trust-registry'

const MINIMIZE_CHANNEL = 'window:minimize'
const MAXIMIZE_CHANNEL = 'window:maximize'
const IS_MAXIMIZED_CHANNEL = 'window:isMaximized'
const REQUEST_CLOSE_CHANNEL = 'window:request-close'
const POPUP_MENU_CHANNEL = 'menu:popup'
const SYNC_TRAFFIC_LIGHTS_CHANNEL = 'ui:sync-traffic-lights'
const MAXIMIZE_CHANGED_CHANNEL = 'window:maximize-changed'

export type AuxiliaryRequestCloseHandler = (record: ManagedWindowRecord<BrowserWindow>) => void

export type MaximizeRelayWindow = {
  isDestroyed: () => boolean
  on(event: 'maximize' | 'unmaximize', listener: () => void): unknown
  removeListener?(event: 'maximize' | 'unmaximize', listener: () => void): unknown
  webContents: { isDestroyed: () => boolean; send: (channel: string, maximized: boolean) => void }
}

type PrimaryWindowChromeBinding = {
  readonly window: BrowserWindow
  readonly webContents: BrowserWindow['webContents']
  readonly onRequestClose: () => void
}

type ResolvedWorkbenchTarget =
  | {
      readonly role: 'primary'
      readonly window: BrowserWindow
      readonly record: ManagedWindowRecord<BrowserWindow> | null
    }
  | {
      readonly role: 'auxiliary-workbench'
      readonly window: BrowserWindow
      readonly record: ManagedWindowRecord<BrowserWindow>
    }

let activePrimaryBinding: PrimaryWindowChromeBinding | null = null
let auxiliaryRequestCloseHandler: AuxiliaryRequestCloseHandler | null = null

function matchesBoundPrimaryMainFrame(event: IpcMainEvent | IpcMainInvokeEvent): boolean {
  if (!activePrimaryBinding || activePrimaryBinding.window.isDestroyed()) {
    return false
  }
  const mainFrame = readSenderMainFrame(activePrimaryBinding.webContents)
  return (
    event.sender === activePrimaryBinding.webContents &&
    isLiveTopLevelWindowSender(event.sender) &&
    event.senderFrame != null &&
    mainFrame != null &&
    event.senderFrame === mainFrame
  )
}

function resolveAuthorizedWorkbenchTarget(
  event: IpcMainEvent | IpcMainInvokeEvent,
  channel: string
): ResolvedWorkbenchTarget | null {
  const record = windowRegistry.fromSender(event.sender)
  if (record) {
    if (!authorizeWorkbenchSender(event, channel).ok) {
      return null
    }
    if (record.role === 'primary') {
      return { role: 'primary', window: record.window, record }
    }
    if (record.role === 'auxiliary-workbench') {
      return { role: 'auxiliary-workbench', window: record.window, record }
    }
    return null
  }
  if (activePrimaryBinding && matchesBoundPrimaryMainFrame(event)) {
    return { role: 'primary', window: activePrimaryBinding.window, record: null }
  }
  // Emit standard trust-rejection diagnostics for any unauthorized or sub-frame caller.
  authorizeWorkbenchSender(event, channel)
  return null
}

function handleMinimize(event: IpcMainEvent): void {
  const target = resolveAuthorizedWorkbenchTarget(event, MINIMIZE_CHANNEL)
  if (target && !target.window.isDestroyed()) {
    target.window.minimize()
  }
}

function handleMaximize(event: IpcMainEvent): void {
  const target = resolveAuthorizedWorkbenchTarget(event, MAXIMIZE_CHANNEL)
  if (!target || target.window.isDestroyed()) {
    return
  }
  if (target.window.isMaximized()) {
    target.window.unmaximize()
  } else {
    target.window.maximize()
  }
}

function handleIsMaximized(event: IpcMainInvokeEvent): boolean {
  const target = resolveAuthorizedWorkbenchTarget(event, IS_MAXIMIZED_CHANNEL)
  return Boolean(target && !target.window.isDestroyed() && target.window.isMaximized())
}

function handlePopupMenu(event: IpcMainEvent): void {
  const target = resolveAuthorizedWorkbenchTarget(event, POPUP_MENU_CHANNEL)
  if (target && !target.window.isDestroyed()) {
    Menu.getApplicationMenu()?.popup({ window: target.window })
  }
}

function handleSyncTrafficLights(event: IpcMainEvent, zoomFactor: unknown): void {
  const target = resolveAuthorizedWorkbenchTarget(event, SYNC_TRAFFIC_LIGHTS_CHANNEL)
  if (
    target &&
    !target.window.isDestroyed() &&
    typeof zoomFactor === 'number' &&
    Number.isFinite(zoomFactor)
  ) {
    syncTrafficLightPosition(target.window, zoomFactor)
  }
}

function handleRequestClose(event: IpcMainEvent): void {
  const target = resolveAuthorizedWorkbenchTarget(event, REQUEST_CLOSE_CHANNEL)
  if (!target || target.window.isDestroyed()) {
    return
  }
  if (target.role === 'primary') {
    if (activePrimaryBinding && activePrimaryBinding.window === target.window) {
      activePrimaryBinding.onRequestClose()
    }
    return
  }
  if (auxiliaryRequestCloseHandler) {
    auxiliaryRequestCloseHandler(target.record)
  } else if (!target.record.window.isDestroyed()) {
    target.record.window.close()
  }
}

const ROUTED_SEND_HANDLERS = [
  [MINIMIZE_CHANNEL, handleMinimize],
  [MAXIMIZE_CHANNEL, handleMaximize],
  [REQUEST_CLOSE_CHANNEL, handleRequestClose],
  [POPUP_MENU_CHANNEL, handlePopupMenu],
  [SYNC_TRAFFIC_LIGHTS_CHANNEL, handleSyncTrafficLights]
] as const

/** Idempotently register process-global window chrome IPC handlers across window recreations. */
export function registerRoutedWindowChromeIpc(): void {
  for (const [channel, listener] of ROUTED_SEND_HANDLERS) {
    ipcMain.removeListener(channel, listener)
    ipcMain.on(channel, listener)
  }
  ipcMain.removeHandler(IS_MAXIMIZED_CHANNEL)
  ipcMain.handle(IS_MAXIMIZED_CHANNEL, handleIsMaximized)
  installAuxiliaryContentWidthHandler()
}

export function bindPrimaryWindowChromeCloseRequest(
  window: BrowserWindow,
  onRequestClose: () => void
): () => void {
  registerRoutedWindowChromeIpc()
  const binding: PrimaryWindowChromeBinding = {
    window,
    webContents: window.webContents,
    onRequestClose
  }
  activePrimaryBinding = binding
  return () => {
    if (activePrimaryBinding === binding) {
      activePrimaryBinding = null
    }
  }
}

export function setAuxiliaryRequestCloseHandler(
  handler: AuxiliaryRequestCloseHandler | null
): () => void {
  auxiliaryRequestCloseHandler = handler
  return () => {
    if (auxiliaryRequestCloseHandler === handler) {
      auxiliaryRequestCloseHandler = null
    }
  }
}

export function installWindowMaximizeRelay(
  window: MaximizeRelayWindow,
  options?: { shouldRelay?: () => boolean }
): { dispose: () => void } {
  // Capture webContents up front because Electron throws if accessed after 'closed'.
  const contents = window.webContents
  const sendMaximized = (maximized: boolean): void => {
    if (options?.shouldRelay && !options.shouldRelay()) {
      return
    }
    if (window.isDestroyed() || contents.isDestroyed()) {
      return
    }
    contents.send(MAXIMIZE_CHANGED_CHANNEL, maximized)
  }
  const onMaximize = (): void => sendMaximized(true)
  const onUnmaximize = (): void => sendMaximized(false)
  window.on('maximize', onMaximize)
  window.on('unmaximize', onUnmaximize)
  let disposed = false
  return {
    dispose: () => {
      if (disposed) {
        return
      }
      disposed = true
      if (!window.isDestroyed()) {
        window.removeListener?.('maximize', onMaximize)
        window.removeListener?.('unmaximize', onUnmaximize)
      }
    }
  }
}
