import {
  app,
  type BrowserWindow,
  type Event as ElectronEvent,
  type WebContents,
  type WebPreferences
} from 'electron'
import { join } from 'node:path'
import { ORCA_BROWSER_GUEST_WEB_PREFERENCES } from '../../../shared/browser/guest-lifecycle/browser-guest-web-preferences'
import {
  parsePluginFrameUrl,
  readPluginFramePartitionKey
} from '../../../shared/plugins/frames/plugin-frame-guest'
import { associateBrowserExtensionSidePanelGuest } from '../../browser/extensions/side-panel/browser-extension-side-panel-guests'
import { associateBrowserPageAttach } from '../../browser/guest-lifecycle/browser-page-attach'
import {
  admitPluginFrameAttach,
  attachPluginFrameGuest,
  PLUGIN_FRAME_GUEST_RENDERER_ARGUMENTS
} from '../../plugins/panels/guest-isolation/plugin-frame-guest-registry'
import { resolveMainBundleDir } from '../../worker-threads/worker-thread-entry-path'
import { windowRegistry } from '../registry/managed-window-registry'
import { WEB_CONTENTS_MAX_LISTENERS_PER_EVENT } from '../web-contents-listener-budget'
import { registerHostFrameNavigationGuard } from './host-frame-navigation-guard'
import { installPrivilegedWindowNavigationPolicy } from './privileged-window-navigation'

export type AuxiliaryWebviewAttachInput = {
  partition?: string | null
  src?: string | null
}

export type AuxiliaryWebviewAttachDecision = 'admit-plugin' | 'reject'

// Derived by Electron from the embedder (zoom follows the host window); everything else is pinned.
const PLUGIN_FRAME_GUEST_INHERITED_PREFERENCES: ReadonlySet<string> = new Set(['zoomFactor'])

const guardedApps = new WeakSet<object>()
const processGuardedContents = new WeakSet<WebContents>()
const installedPrimaryWindows = new WeakSet<WebContents>()
const installedAuxiliaryWindows = new WeakSet<WebContents>()

/** Auxiliary workbench windows may attach only isolated plugin `<webview>` guests on their own origin. */
export function decideAuxiliaryWebviewAttach(
  input: AuxiliaryWebviewAttachInput
): AuxiliaryWebviewAttachDecision {
  const partition = typeof input.partition === 'string' ? input.partition : ''
  const src = typeof input.src === 'string' ? input.src : ''
  const partitionKey = readPluginFramePartitionKey(partition)
  if (partitionKey === null) {
    return 'reject'
  }
  const target = parsePluginFrameUrl(src)
  return target !== null && target.frameKey === partitionKey ? 'admit-plugin' : 'reject'
}

export function resolvePluginFrameGuestPreload(): string {
  return join(resolveMainBundleDir(__dirname), 'plugin-frame-guest-preload.js')
}

/** Renderer markup is a request: main drops every preference it did not pin, then pins its set. */
export function hardenPluginFrameGuestPreferences(
  webPreferences: WebPreferences,
  preload: string,
  partition: string
): void {
  // Allowlist, not denylist: a preference Electron adds later cannot reach a plugin guest unreviewed.
  for (const key of Object.keys(webPreferences)) {
    if (!PLUGIN_FRAME_GUEST_INHERITED_PREFERENCES.has(key)) {
      Reflect.deleteProperty(webPreferences, key)
    }
  }
  // Why not a typed field: Electron derives it from `allowpopups` before this event.
  Object.assign(webPreferences, { disablePopups: true })
  Object.assign(webPreferences, ORCA_BROWSER_GUEST_WEB_PREFERENCES, {
    partition,
    preload,
    additionalArguments: [...PLUGIN_FRAME_GUEST_RENDERER_ARGUMENTS],
    sandbox: true,
    contextIsolation: true,
    nodeIntegration: false,
    nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    javascript: true,
    plugins: false,
    navigateOnDragDrop: false,
    spellcheck: false,
    // Plugins have Orca's own UI for prompts; alert/confirm would block the guest silently.
    disableDialogs: true,
    enableBlinkFeatures: '',
    disableBlinkFeatures: ''
  } satisfies WebPreferences)
}

function enforceAuxiliaryWillAttachWebview(
  event: ElectronEvent,
  webPreferences: WebPreferences,
  params: Record<string, string>
): void {
  const partition = typeof webPreferences.partition === 'string' ? webPreferences.partition : ''
  const src = typeof params.src === 'string' ? params.src : ''
  if (
    decideAuxiliaryWebviewAttach({ partition, src }) !== 'admit-plugin' ||
    !admitPluginFrameAttach(partition, src)
  ) {
    event.preventDefault()
    return
  }
  hardenPluginFrameGuestPreferences(webPreferences, resolvePluginFrameGuestPreload(), partition)
  delete params.preload
  delete params.allowpopups
}

function enforceAuxiliaryDidAttachWebview(guest: WebContents, host: WebContents): void {
  if (!attachPluginFrameGuest(guest, host) && !guest.isDestroyed()) {
    guest.close({ waitForBeforeUnload: false })
  }
}

/** Process-once `web-contents-created` guard shared across primary and auxiliary windows. */
export function installProcessWebviewSecurityGuard(primaryHostContents?: WebContents): void {
  if (primaryHostContents) {
    installedPrimaryWindows.add(primaryHostContents)
  }
  if (guardedApps.has(app)) {
    return
  }
  guardedApps.add(app)
  app.on('web-contents-created', (_event, contents) => {
    // Each browser subsystem watches a page's lifetime, so a restore alone passes Node's default 10.
    if (contents.getType() === 'webview') {
      contents.setMaxListeners(WEB_CONTENTS_MAX_LISTENERS_PER_EVENT)
    }
    associateBrowserPageAttach(contents)
    associateBrowserExtensionSidePanelGuest(contents)
    if (contents.getType() === 'webview' || processGuardedContents.has(contents)) {
      return
    }
    processGuardedContents.add(contents)
    contents.on('will-attach-webview', (event, webPreferences, params) => {
      if (installedAuxiliaryWindows.has(contents) || installedPrimaryWindows.has(contents)) {
        return
      }
      const role = windowRegistry.fromSender(contents)?.role
      if (role === 'primary') {
        return
      }
      if (role === 'auxiliary-workbench') {
        enforceAuxiliaryWillAttachWebview(event, webPreferences, params)
        return
      }
      // Fail closed for companion windows (dashboard-popout, workspace-space), popups, and unknown hosts.
      event.preventDefault()
    })
    contents.on('did-attach-webview', (_event, guest) => {
      if (installedAuxiliaryWindows.has(contents) || installedPrimaryWindows.has(contents)) {
        return
      }
      const role = windowRegistry.fromSender(contents)?.role
      if (role === 'primary') {
        return
      }
      if (role === 'auxiliary-workbench') {
        enforceAuxiliaryDidAttachWebview(guest, contents)
        return
      }
      if (!guest.isDestroyed()) {
        guest.close({ waitForBeforeUnload: false })
      }
    })
  })
}

/** Installs navigation, WebRTC, host-frame, and plugin-only `<webview>` fences on an auxiliary window. */
export function installAuxiliaryWebviewSecurity(auxiliaryWindow: BrowserWindow): void {
  installProcessWebviewSecurityGuard()
  const contents = auxiliaryWindow.webContents
  if (installedAuxiliaryWindows.has(contents)) {
    return
  }
  installedAuxiliaryWindows.add(contents)
  installPrivilegedWindowNavigationPolicy(contents)
  // Plugin panels are frames of this renderer; apply the same WebRTC IP fence as the primary window.
  contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
  registerHostFrameNavigationGuard(contents)
  contents.on('will-attach-webview', (event, webPreferences, params) => {
    enforceAuxiliaryWillAttachWebview(event, webPreferences, params)
  })
  contents.on('did-attach-webview', (_event, guest) => {
    enforceAuxiliaryDidAttachWebview(guest, contents)
  })
}
