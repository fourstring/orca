import { app, nativeImage, type BrowserWindow, type WebContents } from 'electron'
import type { PluginViewRequestBody } from '../../../shared/plugins/view/plugin-view-protocol'
import { setPluginViewForRpc } from '../../runtime/rpc/methods/plugins/plugin-rpc-slots'
import { windowRegistry } from '../../window/registry/managed-window-registry'
import type { PluginService } from '../plugin-service'
import {
  livePluginFrameGuests,
  setPluginFrameGuestLogSink
} from '../panels/guest-isolation/plugin-frame-guest-diagnostics'
import { setPluginHostRendererRequest } from './plugin-host-renderer-actions'
import { requestPluginViewFromRenderer } from './plugin-view-renderer-relay'

const HOST_ACTION_TIMEOUT_MS = 10_000
const MAX_TRACKED_CAPTURES = 128

function liveWindow(window: BrowserWindow | null | undefined): BrowserWindow | null {
  return window && !window.isDestroyed() ? window : null
}

function liveWebContents(window: BrowserWindow | null): WebContents | null {
  return window && !window.isDestroyed() && !window.webContents.isDestroyed()
    ? window.webContents
    : null
}

/** Keeps only live guests hosted by `hostContents` (when `hostWebContents` is populated). */
export function filterPluginFrameGuestsForHost(
  guests: readonly WebContents[],
  hostContents: WebContents | null
): WebContents[] {
  if (!hostContents) {
    return []
  }
  return guests.filter((guest) => {
    if (guest.isDestroyed()) {
      return false
    }
    const host: WebContents | null | undefined = guest.hostWebContents
    return host == null || host === hostContents
  })
}

/** Routes plugin desktop view requests by request kind and tracks capture ownership for teardown. */
export function createPluginViewWindowRouter(getMainWindow: () => BrowserWindow | null): {
  resolvePrimaryWindow: () => BrowserWindow | null
  resolveRightSidebarWindow: () => BrowserWindow | null
  resolveTargetWindow: (
    body: PluginViewRequestBody,
    originatingSender?: WebContents | null
  ) => BrowserWindow | null
} {
  const captureOwners = new Map<string, WeakRef<BrowserWindow>>()
  let lastUnscopedCaptureOwner: WeakRef<BrowserWindow> | null = null

  const resolvePrimaryWindow = (): BrowserWindow | null =>
    liveWindow(windowRegistry.getPrimaryWindow()) ?? liveWindow(getMainWindow())

  const resolveRightSidebarWindow = (): BrowserWindow | null =>
    liveWindow(windowRegistry.getSurfaceOwnerWindow('right-sidebar')) ?? resolvePrimaryWindow()

  const resolveTrackedWindow = (window: BrowserWindow | undefined): BrowserWindow | null => {
    const alive = liveWindow(window)
    if (!alive) {
      return null
    }
    const sender = liveWebContents(alive)
    return (sender ? liveWindow(windowRegistry.fromSender(sender)?.window) : null) ?? alive
  }

  const recordCaptureOwner = (captureId: string | undefined, owner: BrowserWindow | null): void => {
    if (!owner) {
      return
    }
    if (captureId) {
      if (captureOwners.size >= MAX_TRACKED_CAPTURES && !captureOwners.has(captureId)) {
        const oldest = captureOwners.keys().next().value
        if (oldest !== undefined) {
          captureOwners.delete(oldest)
        }
      }
      captureOwners.set(captureId, new WeakRef(owner))
      return
    }
    lastUnscopedCaptureOwner = new WeakRef(owner)
  }

  const resolveTargetWindow = (
    body: PluginViewRequestBody,
    originatingSender?: WebContents | null
  ): BrowserWindow | null => {
    switch (body.kind) {
      case 'open-panel': {
        const target = resolveRightSidebarWindow()
        if (body.capture) {
          recordCaptureOwner(body.capture.captureId, target)
        }
        return target
      }
      case 'replay-panel': {
        const target = resolveRightSidebarWindow()
        recordCaptureOwner(undefined, target)
        return target
      }
      case 'capture-chrome': {
        const target = resolvePrimaryWindow()
        recordCaptureOwner(body.captureId, target)
        return target
      }
      case 'open-editor': {
        const target = resolvePrimaryWindow()
        if (body.capture) {
          recordCaptureOwner(body.capture.captureId, target)
        }
        return target
      }
      case 'end-capture': {
        if (originatingSender !== undefined && originatingSender !== null) {
          const senderWindow = originatingSender.isDestroyed()
            ? null
            : liveWindow(windowRegistry.fromSender(originatingSender)?.window)
          if (body.captureId !== undefined) {
            captureOwners.delete(body.captureId)
          } else {
            const unscoped = lastUnscopedCaptureOwner?.deref()
            if (
              (senderWindow && unscoped === senderWindow) ||
              (unscoped && !liveWindow(unscoped))
            ) {
              lastUnscopedCaptureOwner = null
            }
          }
          // Explicit sender closed/unregistered: drop teardown rather than disturbing primary.
          return senderWindow
        }
        if (body.captureId !== undefined) {
          if (captureOwners.has(body.captureId)) {
            const tracked = captureOwners.get(body.captureId)?.deref()
            captureOwners.delete(body.captureId)
            return resolveTrackedWindow(tracked)
          }
          return resolvePrimaryWindow()
        }
        if (lastUnscopedCaptureOwner !== null) {
          const tracked = lastUnscopedCaptureOwner.deref()
          lastUnscopedCaptureOwner = null
          return resolveTrackedWindow(tracked)
        }
        return resolvePrimaryWindow()
      }
      case 'open-file':
      case 'run-action':
      case 'open-folder-workspace':
        return resolvePrimaryWindow()
    }
  }

  return { resolvePrimaryWindow, resolveRightSidebarWindow, resolveTargetWindow }
}

/** Guest console lines into plugin logs, and `plugins.open` / `plugins.shot` for the desktop
 *  app; a headless serve leaves open and shot refusing. */
export function bindPluginDesktopViews(
  serveMode: boolean,
  service: PluginService,
  getMainWindow: () => BrowserWindow | null
): void {
  setPluginFrameGuestLogSink((pluginKey) => service.captureLog(pluginKey))
  if (serveMode) {
    setPluginViewForRpc(null)
    setPluginHostRendererRequest(null)
    return
  }
  const router = createPluginViewWindowRouter(getMainWindow)
  setPluginHostRendererRequest((body) => {
    const contents = liveWebContents(router.resolveTargetWindow(body))
    return contents ? requestPluginViewFromRenderer(contents, body, HOST_ACTION_TIMEOUT_MS) : null
  })
  setPluginViewForRpc(async () => {
    const [{ createPluginViewDesktop }, { isPluginShotWindowShown }, { listPluginsForClients }] =
      await Promise.all([
        import('./plugin-view-desktop'),
        import('./plugin-shot-policy'),
        import('../discovery/plugin-client-list')
      ])
    const createForWindow = (resolveWindow: () => BrowserWindow | null) =>
      createPluginViewDesktop({
        rendererContents: () => liveWebContents(resolveWindow()),
        windowShown: () => {
          const window = resolveWindow()
          return window !== null && isPluginShotWindowShown(window)
        },
        source: {
          list: () => listPluginsForClients(service),
          findValidPlugin: (pluginKey) => service.findValidPlugin(pluginKey)
        },
        logsSince: (pluginKey, cursor) => service.getLogsSince(pluginKey, cursor),
        guestsOf: (pluginKey) =>
          filterPluginFrameGuestsForHost(
            livePluginFrameGuests(pluginKey),
            liveWebContents(resolveWindow())
          ),
        imageFromBitmap: (bitmap, size) => nativeImage.createFromBitmap(bitmap, size),
        shotScratchRoot: () => app.getPath('temp')
      })
    const primaryView = createForWindow(router.resolvePrimaryWindow)
    const rightSidebarView = createForWindow(router.resolveRightSidebarWindow)
    return {
      open: (params) =>
        params.filePath !== undefined ? primaryView.open(params) : rightSidebarView.open(params),
      shot: (params) => rightSidebarView.shot(params),
      shotReplay: (params) => rightSidebarView.shotReplay(params),
      shotEditor: (params) => primaryView.shotEditor(params),
      shotChrome: (params) => primaryView.shotChrome(params)
    }
  })
}
