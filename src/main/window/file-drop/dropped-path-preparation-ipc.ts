import { app, ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron'
import type {
  PrepareDroppedPathsRequest,
  PreparedDroppedPaths
} from '../../../shared/file-import/native-file-drop-preparation'
import { windowRegistry } from '../registry/managed-window-registry'
import {
  isLiveTopLevelWindowSender,
  readSenderMainFrame,
  requireWorkbenchSender
} from '../registry/window-sender-trust-registry'
import type {
  createDroppedPathPreparationQueue,
  DroppedPathPreparationDeps,
  windowDragTempCopyLane
} from './dropped-path-preparation'
import type { getDragTempCopyRoot } from './dragged-temp-file-copy'
import type { getDarwinUserTempDir } from './darwin-user-temp-dir'
import type { abortWhenRendererGone } from '../../ipc/renderer-requests/renderer-lifetime-abort'

const PREPARE_DROPPED_PATHS_CHANNEL = 'fs:prepareDroppedPaths'

type LoadedPreparationModules = {
  createDroppedPathPreparationQueue: typeof createDroppedPathPreparationQueue
  windowDragTempCopyLane: typeof windowDragTempCopyLane
  getDragTempCopyRoot: typeof getDragTempCopyRoot
  getDarwinUserTempDir: typeof getDarwinUserTempDir
  abortWhenRendererGone: typeof abortWhenRendererGone
}

type PrimaryDroppedPathBinding = {
  readonly window: BrowserWindow
  readonly webContents: BrowserWindow['webContents']
}

let activePrimaryBinding: PrimaryDroppedPathBinding | null = null
let activeLocalChatAttachmentStore:
  | DroppedPathPreparationDeps['localChatAttachmentStore']
  | undefined
let loadedModulesPromise: Promise<LoadedPreparationModules> | null = null

function loadPreparationModules(): Promise<LoadedPreparationModules> {
  if (!loadedModulesPromise) {
    loadedModulesPromise = Promise.all([
      import('./dropped-path-preparation'),
      import('./dragged-temp-file-copy'),
      import('./darwin-user-temp-dir'),
      import('../../ipc/renderer-requests/renderer-lifetime-abort')
    ])
      .then(
        ([
          { createDroppedPathPreparationQueue, windowDragTempCopyLane },
          { getDragTempCopyRoot },
          { getDarwinUserTempDir },
          { abortWhenRendererGone }
        ]) => ({
          createDroppedPathPreparationQueue,
          windowDragTempCopyLane,
          getDragTempCopyRoot,
          getDarwinUserTempDir,
          abortWhenRendererGone
        })
      )
      .catch((error: unknown) => {
        loadedModulesPromise = null
        throw error
      })
  }
  return loadedModulesPromise
}

function authorizeDroppedPathSender(event: IpcMainInvokeEvent): void {
  if (windowRegistry.fromSender(event.sender)) {
    requireWorkbenchSender(event, PREPARE_DROPPED_PATHS_CHANNEL)
    return
  }
  const mainFrame = activePrimaryBinding
    ? readSenderMainFrame(activePrimaryBinding.webContents)
    : null
  if (
    activePrimaryBinding &&
    !activePrimaryBinding.window.isDestroyed() &&
    event.sender === activePrimaryBinding.webContents &&
    isLiveTopLevelWindowSender(event.sender) &&
    event.senderFrame != null &&
    mainFrame != null &&
    event.senderFrame === mainFrame
  ) {
    return
  }
  requireWorkbenchSender(event, PREPARE_DROPPED_PATHS_CHANNEL)
}

async function handlePrepareDroppedPaths(
  event: IpcMainInvokeEvent,
  args: unknown
): Promise<PreparedDroppedPaths> {
  authorizeDroppedPathSender(event)
  if (!isPrepareDroppedPathsRequest(args)) {
    throw new Error('Invalid dropped paths request')
  }
  const { createRejectedNativeFileDropPayload, validateNativeFileDropPaths } =
    await import('../../../shared/file-import/native-file-drop')
  const validation = validateNativeFileDropPaths(args.paths)
  if (validation.status === 'rejected') {
    return {
      paths: [],
      failures: [createRejectedNativeFileDropPayload(validation)]
    }
  }
  const {
    createDroppedPathPreparationQueue,
    windowDragTempCopyLane,
    getDragTempCopyRoot,
    getDarwinUserTempDir,
    abortWhenRendererGone
  } = await loadPreparationModules()
  const sender = event.sender
  if (sender.isDestroyed()) {
    throw new Error('Dropped paths must come from a live workbench window')
  }
  const prepare = createDroppedPathPreparationQueue(
    {
      platform: process.platform,
      localChatAttachmentStore: activeLocalChatAttachmentStore,
      getCopyEnvironment: async () => ({
        platform: process.platform,
        sourceTempRoot: await getDarwinUserTempDir(),
        copyRoot: getDragTempCopyRoot(app.getPath('temp'))
      }),
      watchRenderer: () => abortWhenRendererGone(sender)
    },
    windowDragTempCopyLane
  )
  return prepare(args)
}

export function registerDroppedPathPreparation(
  mainWindow: BrowserWindow,
  localChatAttachmentStore?: DroppedPathPreparationDeps['localChatAttachmentStore']
): void {
  const binding: PrimaryDroppedPathBinding = {
    window: mainWindow,
    webContents: mainWindow.webContents
  }
  activePrimaryBinding = binding
  activeLocalChatAttachmentStore = localChatAttachmentStore
  mainWindow.on('closed', () => {
    if (activePrimaryBinding === binding) {
      activePrimaryBinding = null
    }
  })
  ipcMain.removeHandler(PREPARE_DROPPED_PATHS_CHANNEL)
  ipcMain.handle(PREPARE_DROPPED_PATHS_CHANNEL, handlePrepareDroppedPaths)
}

function isPrepareDroppedPathsRequest(value: unknown): value is PrepareDroppedPathsRequest {
  return (
    !!value &&
    typeof value === 'object' &&
    'consumer' in value &&
    (value.consumer === 'agent' ||
      value.consumer === 'main-reader' ||
      value.consumer === 'local-chat') &&
    'paths' in value &&
    Array.isArray(value.paths) &&
    value.paths.every((path: unknown) => typeof path === 'string')
  )
}
