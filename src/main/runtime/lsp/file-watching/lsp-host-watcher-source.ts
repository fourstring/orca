import { stat } from 'node:fs/promises'
import { isWslUncPath } from '../../../../shared/file-access/wsl-paths'
import { WATCHER_IGNORE_DIRS } from '../../../../shared/file-watch/watcher-ignore-dirs'
import { subscribeViaRuntimeWatcherProcess } from '../../../ipc/filesystem/watcher-process/parcel-watcher-process'
import { buildParcelWatcherIgnoreOptions } from '../../../ipc/filesystem/watchers/filesystem-watcher-ignore'
import {
  findCoveringLocalWatchRoot,
  observeLocalWatcherEvents
} from '../../../ipc/filesystem/watchers/local-watcher-event-observers'
import { beginWatcherInstall } from '../../../workspaces/removal/watcher-removal-gate'
import { watchFileExplorerInWatcherProcess } from '../../files/watch/file-watcher-host'
import { registerRuntimeFileWatcherRelease } from '../../files/watch/file-watcher-leases'

export type LspRawHostWatchEvent = {
  readonly kind: 'create' | 'update' | 'delete' | 'rename' | 'overflow'
  readonly absolutePath: string
  readonly oldAbsolutePath?: string
  readonly isDirectory?: boolean
}

export type LspWatchedRootRelease = () => Promise<void> | void

export type LspHostWatcherCallbacks = {
  readonly onEvents: (events: readonly LspRawHostWatchEvent[]) => void
  readonly onTerminalError?: (error: Error) => void
}

export type LspHostWatcherSource = {
  readonly observePassiveEvents?: (
    onEvents: (rootPath: string, events: readonly LspRawHostWatchEvent[]) => void
  ) => () => void
  readonly isCoveredByExistingWatcher?: (rootPath: string) => boolean
  readonly watchRoot: (
    rootPath: string,
    callbacks: LspHostWatcherCallbacks,
    signal?: AbortSignal
  ) => Promise<LspWatchedRootRelease>
}

export type RuntimeLspHostWatcherSourceOptions = {
  readonly runtimeId?: string
  readonly preferExistingLocalUiWatcher?: boolean
}

const LSP_WATCH_EVENT_LIMIT = 200

async function openNativeRuntimeRootWatcher(
  rootPath: string,
  callbacks: LspHostWatcherCallbacks,
  signal?: AbortSignal
): Promise<() => Promise<void>> {
  const onError = (error: Error): void => {
    callbacks.onTerminalError?.(error)
  }
  if (process.platform !== 'win32') {
    return watchFileExplorerInWatcherProcess(
      rootPath,
      (events) => callbacks.onEvents(events),
      onError,
      signal
    )
  }
  const subscription = await subscribeViaRuntimeWatcherProcess(
    rootPath,
    (err, events) => {
      if (err) {
        onError(err)
        return
      }
      if (events.length === 0) {
        return
      }
      callbacks.onEvents(
        events.map((event) => ({
          kind: event.type,
          absolutePath: event.path,
          isDirectory: event.isDirectory
        }))
      )
    },
    {
      ...buildParcelWatcherIgnoreOptions(WATCHER_IGNORE_DIRS),
      backend: 'windows'
    },
    {
      delivery: { maxEventsPerBatch: LSP_WATCH_EVENT_LIMIT },
      onTerminalError: onError,
      signal
    }
  )
  return () => subscription.unsubscribe()
}

export function createRuntimeLspHostWatcherSource(
  options: RuntimeLspHostWatcherSourceOptions = {}
): LspHostWatcherSource {
  return {
    observePassiveEvents(onEvents) {
      return observeLocalWatcherEvents({
        onEvents(root, events) {
          if (events.length === 0) {
            return
          }
          onEvents(
            root.rootPath,
            events.map((event) => ({
              kind: event.type,
              absolutePath: event.path
            }))
          )
        },
        onInterrupted() {
          // Overflow/interruption loses path precision; LSPs resync on next save/open.
        }
      })
    },
    ...(options.preferExistingLocalUiWatcher
      ? {
          isCoveredByExistingWatcher(rootPath: string): boolean {
            return findCoveringLocalWatchRoot(rootPath) !== null
          }
        }
      : {}),
    async watchRoot(rootPath, callbacks, signal) {
      if (signal?.aborted) {
        return () => undefined
      }
      // Never cold-start a stopped WSL distro from background LSP watcher setup.
      if (process.platform === 'win32' && isWslUncPath(rootPath)) {
        return () => undefined
      }
      const open = async (): Promise<(() => Promise<void>) | null> => {
        const finishInstall = beginWatcherInstall(rootPath, undefined)
        try {
          const stats = await stat(rootPath).catch(() => null)
          if (!stats?.isDirectory() || signal?.aborted) {
            return null
          }
          return await openNativeRuntimeRootWatcher(rootPath, callbacks, signal)
        } finally {
          finishInstall()
        }
      }
      const initialRelease = await open().catch(() => null)
      if (!initialRelease) {
        return () => undefined
      }
      if (signal?.aborted) {
        await initialRelease().catch(() => undefined)
        return () => undefined
      }
      if (!options.runtimeId) {
        return initialRelease
      }
      return registerRuntimeFileWatcherRelease(
        options.runtimeId,
        undefined,
        [rootPath],
        initialRelease,
        async () => (await open()) ?? (async () => undefined),
        (error) => callbacks.onTerminalError?.(error)
      )
    }
  }
}
