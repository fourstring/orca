/** App workbench windows as the WSL move's write hold reloads them (wsl-move-window-write-hold.ts). */
import type { WebContents } from 'electron'
import type { Store } from '../../persistence/loading-store/store'
import type { WslMoveReloadableWindow } from '../../persistence/moving-wsl-projects/quiescence/wsl-move-window-write-hold'
import { windowRegistry } from '../../window/registry/managed-window-registry'

/**
 * Settings cannot restore its page, so a reload from it would open General (and keep reopening
 * there on launch); land on the workspace view, which the move already focused on its projects.
 */
export function leaveSettingsForWslMoveReload(ui: Pick<Store, 'getUI' | 'updateUI'>): void {
  if (ui.getUI().activeView === 'settings') {
    ui.updateUI({ activeView: 'terminal' })
  }
}

function collectLiveReloadTargets(fallbackContents?: WebContents | null): WebContents[] {
  const targets: WebContents[] = []
  const seenIds = new Set<number>()
  const seenRefs = new Set<WebContents>()

  const add = (contents: WebContents | null | undefined): void => {
    if (!contents || contents.isDestroyed() || seenRefs.has(contents)) {
      return
    }
    if (typeof contents.id === 'number') {
      if (seenIds.has(contents.id)) {
        return
      }
      seenIds.add(contents.id)
    }
    seenRefs.add(contents)
    targets.push(contents)
  }

  for (const contents of windowRegistry.listWorkbenchWebContents()) {
    add(contents)
  }
  add(fallbackContents)
  return targets
}

function createCompositeReloadableWindow(targets: readonly WebContents[]): WslMoveReloadableWindow {
  return {
    isDestroyed: () => targets.every((contents) => contents.isDestroyed()),
    reload: () => {
      const registeredContents = windowRegistry.listWorkbenchWebContents()
      const registeredRefs = new Set<WebContents>(registeredContents)
      const registeredIds = new Set(registeredContents.map((contents) => contents.id))
      if (registeredContents.length > 0) {
        windowRegistry.reloadAllWorkbenchWindows()
      }
      // Preserve reload fallback for standalone/unregistered windows passed directly in tests.
      for (const contents of targets) {
        const isRegistered =
          registeredRefs.has(contents) ||
          (typeof contents.id === 'number' && registeredIds.has(contents.id))
        if (!contents.isDestroyed() && !isRegistered) {
          contents.reload()
        }
      }
    },
    allowUnload: () => {
      const cleanups: (() => void)[] = []
      for (const contents of targets) {
        if (contents.isDestroyed()) {
          continue
        }
        const allow = (event: Electron.Event): void => event.preventDefault()
        contents.on('will-prevent-unload', allow)
        cleanups.push(() => {
          if (!contents.isDestroyed()) {
            contents.removeListener('will-prevent-unload', allow)
          }
        })
      }
      return () => {
        for (const cleanup of cleanups) {
          cleanup()
        }
      }
    },
    onLoadedOrGone: (listener: () => void) => {
      const liveTargets = targets.filter((contents) => !contents.isDestroyed())
      if (liveTargets.length === 0) {
        let cancelled = false
        queueMicrotask(() => {
          if (!cancelled) {
            listener()
          }
        })
        return () => {
          cancelled = true
        }
      }
      let remaining = liveTargets.length
      let done = false
      const cleanups: (() => void)[] = []
      for (const contents of liveTargets) {
        let targetSettled = false
        const settleTarget = (): void => {
          if (targetSettled || done) {
            return
          }
          targetSettled = true
          if (!contents.isDestroyed()) {
            contents.removeListener('did-finish-load', settleTarget)
            contents.removeListener('destroyed', settleTarget)
          }
          remaining -= 1
          if (remaining <= 0) {
            done = true
            listener()
          }
        }
        contents.once('did-finish-load', settleTarget)
        contents.once('destroyed', settleTarget)
        cleanups.push(() => {
          if (!contents.isDestroyed()) {
            contents.removeListener('did-finish-load', settleTarget)
            contents.removeListener('destroyed', settleTarget)
          }
        })
      }
      return () => {
        done = true
        for (const cleanup of cleanups) {
          cleanup()
        }
      }
    }
  }
}

export function wslMoveReloadableWindow(
  fallbackContents?: WebContents | null
): WslMoveReloadableWindow {
  return createCompositeReloadableWindow(collectLiveReloadTargets(fallbackContents))
}

export function wslMoveReloadableWorkbenchWindows(
  fallbackContents?: WebContents | null
): WslMoveReloadableWindow | null {
  const targets = collectLiveReloadTargets(fallbackContents)
  return targets.length > 0 ? createCompositeReloadableWindow(targets) : null
}
