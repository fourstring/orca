import { ipcMain, Notification, type BrowserWindow } from 'electron'
import { QUIT_RENDERER_ACK_TIMEOUT_MS } from '../../../shared/app-lifecycle/shutdown/quit-teardown-deadline'
import { translateMain } from '../../i18n/main-i18n'
import type { NativeSettingsProjection } from '../../core-desktop/native-settings-projection'
import {
  resolvePrimaryToAuxiliaryCloseSignal,
  resolveWindowCloseAction
} from './window-close-decision'
import type { CreateMainWindowOptions } from './main-window-contracts'
import type { MainWindowFocusLifecycle } from './main-window-focus-lifecycle'
import type { MainWindowStateLifecycle } from './main-window-state-lifecycle'
import { consumeUserQuitWindowClose, settleUserQuitWindowClose } from './user-quit-window-close'
import {
  getWindowCloseInFlight,
  settleRendererPreparationBeforeClose,
  setWindowCloseInFlight
} from '../renderer-relays/native-unload-coordinator'
import { auxiliaryCloseCoordinator } from '../registry/auxiliary-close-coordinator'
import { bindPrimaryWindowChromeCloseRequest } from '../registry/register-routed-window-chrome-ipc'
import { authorizePrimaryOwnerSender } from '../registry/window-sender-trust-registry'

export function installMainWindowCloseLifecycle(args: {
  focus: MainWindowFocusLifecycle
  mainWindow: BrowserWindow
  opts?: CreateMainWindowOptions
  rendererWebContentsId: number
  state: MainWindowStateLifecycle
  nativeSettings: NativeSettingsProjection | null
}): { dispose: () => void } {
  const { focus, mainWindow, opts, rendererWebContentsId, state, nativeSettings } = args
  auxiliaryCloseCoordinator.dispatch({ type: 'primary-window-attached' })
  // Renderer confirms save/process guards through window:confirm-close.
  let windowCloseConfirmed = false
  const confirmCloseChannel = 'window:confirm-close'
  const closeRequestReceivedChannel = 'window:close-request-received'
  const closeCancelledChannel = 'window:close-cancelled'
  let closeRequestSequence = 0
  let quitRendererAckRequestId: number | null = null
  const rendererWebContents = mainWindow.webContents
  let quitRendererAckTimer: ReturnType<typeof setTimeout> | null = null
  const clearQuitRendererAckTimer = (): void => {
    quitRendererAckRequestId = null
    if (quitRendererAckTimer) {
      clearTimeout(quitRendererAckTimer)
      quitRendererAckTimer = null
    }
  }
  const armQuitRendererAckTimer = (requestId: number): void => {
    quitRendererAckRequestId = requestId
    if (quitRendererAckTimer) {
      return
    }
    // will-quit waits for window close; bound frozen-renderer acknowledgement so Quit remains usable.
    quitRendererAckTimer = setTimeout(() => {
      quitRendererAckTimer = null
      quitRendererAckRequestId = null
      if (mainWindow.isDestroyed()) {
        return
      }
      console.warn('[window] Renderer did not acknowledge quit; destroying unresponsive window')
      auxiliaryCloseCoordinator.dispatch({ type: 'primary-bypass-gone' })
      state.freezeBoundsOnQuit()
      mainWindow.destroy()
    }, QUIT_RENDERER_ACK_TIMEOUT_MS)
    quitRendererAckTimer.unref?.()
  }
  let lastAcknowledgedRequestId = 0
  // First request of the tracked close; any later ack proves the page received that close.
  let trackedCloseFirstRequestId = 0
  const trackCloseRequest = (quitting: boolean): number => {
    const requestId = ++closeRequestSequence
    if (!getWindowCloseInFlight(rendererWebContents)) {
      trackedCloseFirstRequestId = requestId
    }
    setWindowCloseInFlight(rendererWebContents, { quitting })
    return requestId
  }
  const onCloseRequestReceived = (event: Electron.IpcMainEvent, requestId: unknown): void => {
    if (event.sender.id !== rendererWebContentsId) {
      return
    }
    if (typeof requestId === 'number' && requestId > lastAcknowledgedRequestId) {
      lastAcknowledgedRequestId = requestId
    }
    if (requestId === quitRendererAckRequestId) {
      clearQuitRendererAckTimer()
    }
  }

  // The renderer may already be waiting on a durable checkpoint.
  const sendCloseRequestAfterPreparation = (send: () => void): void => {
    const preparation = settleRendererPreparationBeforeClose(mainWindow.webContents)
    if (!preparation) {
      send()
      return
    }
    void preparation.then(() => {
      if (mainWindow.isDestroyed()) {
        return
      }
      // A renderer that died during the reload cannot answer; reenter close through the gone-renderer bypass.
      if (focus.isRendererProcessGone() || (mainWindow.webContents.isCrashed?.() ?? false)) {
        mainWindow.close()
        return
      }
      send()
    })
  }

  // Windows tray minimization owns close when enabled; callers must skip their normal close path.
  const hideToTrayIfEnabled = (): boolean => {
    const isRendererCrashed = mainWindow.webContents.isCrashed?.() ?? false
    if (
      process.platform !== 'win32' ||
      focus.isRendererProcessGone() ||
      isRendererCrashed ||
      opts?.getIsQuitting?.() === true ||
      nativeSettings?.getSettings().minimizeToTrayOnClose !== true
    ) {
      return false
    }
    mainWindow.hide()
    auxiliaryCloseCoordinator.dispatch({ type: 'primary-hidden-to-tray' })
    // Persist the one-time tray notice so later minimize actions stay quiet.
    if (nativeSettings.getUI().trayMinimizeNoticeShown !== true) {
      try {
        new Notification({
          title: 'Orca',
          body: translateMain(
            'tray.minimizeNotice.body',
            'Orca is still running in the system tray'
          )
        }).show()
      } catch {
        // Notification is best-effort — never block hiding the window.
      }
      void nativeSettings.requestCoreWrite({
        kind: 'ui',
        updates: { trayMinimizeNoticeShown: true }
      })
    }
    return true
  }

  mainWindow.on('close', (e) => {
    const userQuitClose = consumeUserQuitWindowClose(mainWindow)
    // Alt+F4/programmatic closes need the same tray guard as the custom X.
    if (!windowCloseConfirmed && !userQuitClose && hideToTrayIfEnabled()) {
      e.preventDefault()
      return
    }
    const isRendererCrashed = mainWindow.webContents.isCrashed?.() ?? false
    // Only gone/crashed renderers can bypass confirmation; hung-but-live renderers must answer (#5787).
    const closeAction = resolveWindowCloseAction({
      windowCloseConfirmed,
      rendererProcessGone: focus.isRendererProcessGone(),
      isRendererCrashed
    })
    if (closeAction !== 'request-confirmation') {
      // Confirmed close reenters here; truly gone renderers cannot answer and must remain closable.
      if (closeAction === 'allow-confirmed') {
        windowCloseConfirmed = false
      }
      auxiliaryCloseCoordinator.dispatch({
        type: resolvePrimaryToAuxiliaryCloseSignal(closeAction)
      })
      // Freeze remembered bounds before teardown resize/move/unmaximize events can overwrite them.
      state.freezeBoundsOnQuit()
      return
    }
    e.preventDefault()
    const isQuitting = opts?.getIsQuitting?.() ?? false
    auxiliaryCloseCoordinator.dispatch({
      type: 'primary-close-requested',
      isQuitting: isQuitting || userQuitClose
    })
    sendCloseRequestAfterPreparation(() => {
      const requestId = trackCloseRequest(isQuitting || userQuitClose)
      // User Quit on serve closes windows without quitting the host; still bound frozen-renderer acknowledgement.
      if (isQuitting || userQuitClose) {
        armQuitRendererAckTimer(requestId)
      }
      // The always-mounted App subscription can confirm even before a workspace exists (#5144).
      mainWindow.webContents.send('window:close-requested', {
        isQuitting,
        requestId
      })
    })
  })
  // A renderer that dies before confirming cannot answer; finish the close a gone renderer may bypass anyway.
  mainWindow.webContents.on('render-process-gone', () => {
    const close = getWindowCloseInFlight(rendererWebContents)
    if (!close || mainWindow.isDestroyed()) {
      return
    }
    setWindowCloseInFlight(rendererWebContents, null)
    // A page that never received an ordinary close (e.g. not yet subscribed after reload) was not closing.
    if (!close.quitting && lastAcknowledgedRequestId < trackedCloseFirstRequestId) {
      return
    }
    clearQuitRendererAckTimer()
    console.warn('[window] Renderer exited during a close request; destroying window')
    auxiliaryCloseCoordinator.dispatch({ type: 'primary-bypass-gone' })
    state.freezeBoundsOnQuit()
    mainWindow.destroy()
  })
  // A veto cancels quit; resume bounds persistence for subsequent user resizing.
  const abortQuit = (): void => {
    settleUserQuitWindowClose(mainWindow)
    setWindowCloseInFlight(rendererWebContents, null)
    state.resumeBoundsPersistence()
    clearQuitRendererAckTimer()
    auxiliaryCloseCoordinator.dispatch({ type: 'quit-aborted' })
    opts?.onQuitAborted?.()
  }
  mainWindow.webContents.on('will-prevent-unload', () => {
    abortQuit()
    mainWindow.webContents.send('window:unload-prevented')
  })
  // Renderer prompts never reach will-prevent-unload. IPC is ordered, so a cancel before the newest ack is stale.
  const onCloseCancelled = (event: Electron.IpcMainEvent): void => {
    if (
      !authorizePrimaryOwnerSender(event, closeCancelledChannel).ok ||
      event.sender.id !== rendererWebContentsId ||
      lastAcknowledgedRequestId !== closeRequestSequence
    ) {
      return
    }
    setWindowCloseInFlight(rendererWebContents, null)
    if (opts?.getIsQuitting?.() === true) {
      abortQuit()
      return
    }
    if (settleUserQuitWindowClose(mainWindow)) {
      state.resumeBoundsPersistence()
      clearQuitRendererAckTimer()
    }
    auxiliaryCloseCoordinator.dispatch({ type: 'primary-close-cancelled' })
  }

  const onConfirmClose = (event: Electron.IpcMainEvent): void => {
    if (
      !authorizePrimaryOwnerSender(event, confirmCloseChannel).ok ||
      event.sender.id !== rendererWebContentsId
    ) {
      return
    }
    settleUserQuitWindowClose(mainWindow)
    setWindowCloseInFlight(rendererWebContents, null)
    clearQuitRendererAckTimer()
    windowCloseConfirmed = true
    auxiliaryCloseCoordinator.dispatch({ type: 'primary-close-confirmed' })
    if (!mainWindow.isDestroyed()) {
      mainWindow.close()
    }
  }
  // Windows close from IPC can misfire; send the renderer close request directly.
  const onRequestClose = (): void => {
    if (mainWindow.isDestroyed()) {
      return
    }
    // Custom X bypasses native close; apply the tray guard here too.
    if (hideToTrayIfEnabled()) {
      return
    }
    auxiliaryCloseCoordinator.dispatch({ type: 'primary-close-requested', isQuitting: false })
    sendCloseRequestAfterPreparation(() => {
      const requestId = trackCloseRequest(false)
      mainWindow.webContents.send('window:close-requested', { isQuitting: false, requestId })
    })
  }
  const onPrimaryWake = (): void => {
    auxiliaryCloseCoordinator.dispatch({ type: 'primary-revealed-from-tray' })
  }
  const onPrimaryClosed = (): void => {
    if (auxiliaryCloseCoordinator.getState().primaryClosePhase !== 'confirmed') {
      auxiliaryCloseCoordinator.dispatch({ type: 'primary-bypass-gone' })
    }
  }
  mainWindow.on('show', onPrimaryWake)
  mainWindow.on('restore', onPrimaryWake)
  mainWindow.on('closed', onPrimaryClosed)
  const unbindChromeCloseRequest = bindPrimaryWindowChromeCloseRequest(mainWindow, onRequestClose)

  ipcMain.on(confirmCloseChannel, onConfirmClose)
  ipcMain.on(closeRequestReceivedChannel, onCloseRequestReceived)
  ipcMain.on(closeCancelledChannel, onCloseCancelled)

  const dispose = (): void => {
    clearQuitRendererAckTimer()
    unbindChromeCloseRequest()
    if (!mainWindow.isDestroyed()) {
      mainWindow.removeListener('show', onPrimaryWake)
      mainWindow.removeListener('restore', onPrimaryWake)
      mainWindow.removeListener('closed', onPrimaryClosed)
    }
    ipcMain.removeListener(confirmCloseChannel, onConfirmClose)
    ipcMain.removeListener(closeRequestReceivedChannel, onCloseRequestReceived)
    ipcMain.removeListener(closeCancelledChannel, onCloseCancelled)
  }
  return { dispose }
}
