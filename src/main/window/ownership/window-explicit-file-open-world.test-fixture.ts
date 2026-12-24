import { workspaceIdentityOf } from '../../../shared/window-ownership/window-claims'
import type { ExplicitOpenFileCommitResult } from '../../../shared/window-ownership/window-open-file'
import {
  asLoaded,
  emptyModel,
  WS
} from '../../../shared/workspace-layout/commands/workspace-layout-command.test-fixture'
import type {
  LayoutApplyReply,
  LayoutCommand
} from '../../../shared/workspace-layout/workspace-layout-command-types'
import { applyLayoutCommand } from '../../../shared/workspace-layout/workspace-layout-commands'
import type {
  WorkspaceLayout,
  WorkspaceLayoutModel
} from '../../../shared/workspace-layout/workspace-layout-model'
import { RuntimeSplitWorkspaces } from '../../runtime/window-ownership/runtime-split-workspace-layout'
import {
  harness,
  WS_ID
} from '../../runtime/window-ownership/window-ownership-tab-windows.test-fixture'
import { createNoopWindowOwnershipPorts } from '../../runtime/window-ownership/window-ownership-validation'
import {
  bindExplicitOpenHarness,
  makeDoc,
  type TestRequestDoc
} from './window-explicit-file-open-harness.test-fixture'

export const WS2 = 'repo::w2'
export const WS2_ID = workspaceIdentityOf('local', WS2)

export async function setupWorld(options?: {
  failNewWindowCommit?: boolean
  failPromotePreview?: boolean
  holdNewWindowOpenFileReady?: boolean
  onBeforeCommit?: () => void
  onAfterCommit?: (result: ExplicitOpenFileCommitResult) => void
  onFocusWindow?: (windowKey: string) => void
  prepareMinimizedTargetForNavigation?: (
    windowKey: string,
    expectedDoc: string
  ) => (() => void) | undefined
}) {
  const world = harness()
  let model: WorkspaceLayoutModel = {
    ...emptyModel(),
    workspaces: {
      [WS]: world.layout(),
      [WS2]: {
        worktreeId: WS2,
        tabs: [
          {
            id: 'w2-term',
            entityId: 'w2-term',
            kind: 'terminal' as const,
            createdAt: 1,
            customTitle: null,
            color: null,
            terminal: { defaultTitle: 'Terminal 1' },
            panes: { root: { type: 'leaf' as const, leafId: 'w2-leaf' } }
          }
        ],
        groups: [{ id: 'w2-g1', tabOrder: ['w2-term'] }]
      }
    }
  }
  let seq = 100
  const syncModelFromWorld = () => {
    model = { ...model, workspaces: { ...model.workspaces, [WS]: world.layout() } }
  }
  const writeModel = (
    command: LayoutCommand,
    run?: {
      visibility?: Parameters<typeof applyLayoutCommand>[2]['visibility']
      onApplied?: (
        result: Extract<LayoutApplyReply, { ok: true }>['result'],
        workspace: WorkspaceLayout | undefined
      ) => boolean | void
    }
  ): LayoutApplyReply => {
    if (options?.failNewWindowCommit && command.type === 'openEditorTab' && command.split) {
      return { ok: false, code: 'group_set_changed' }
    }
    if (options?.failPromotePreview && command.type === 'promotePreviewTab') {
      return { ok: false, code: 'group_set_changed' }
    }
    const res = applyLayoutCommand(model, command, {
      now: () => 1,
      mintId: () => `id-${++seq}`,
      mintLeafId: () => `leaf-${++seq}`,
      ...(run?.visibility ? { visibility: run.visibility } : {})
    })
    if (!res.ok) {
      return { ok: false, code: res.code }
    }
    if (run?.onApplied) {
      const ok = run.onApplied(res.result, res.model.workspaces[command.workspace])
      if (ok === false) {
        return { ok: false, code: 'group_set_changed' }
      }
    }
    model = res.model
    return { ok: true, result: res.result }
  }

  const childKey = await world.popOut(world.b)
  syncModelFromWorld()
  const childGroup = model.workspaces[WS]!.groups.find((g) => g.tabOrder.includes(world.b))!.id
  const mainDoc = makeDoc('main', '1:1')
  const childDoc = makeDoc(childKey, '2:1')
  const documents = new Map<string, TestRequestDoc>([
    ['main', mainDoc],
    [childKey, childDoc]
  ])
  const windowWatchers = new Set<(windowKey: string) => void>()
  const openFileReadyGates = new Map<string, PromiseWithResolvers<boolean>>()
  const openFileReadyEntered = Promise.withResolvers<string>()
  const destroyedWindows: string[] = []
  const focusedWindows: string[] = []
  const openedWindows: string[] = []
  let nextDocNum = 10
  const replaceDoc = (windowKey: string, nextDocId: string) => {
    const prev = documents.get(windowKey)
    prev?.retired.abort()
    const next = makeDoc(windowKey, nextDocId)
    documents.set(windowKey, next)
    windowWatchers.forEach((watcher) => watcher(windowKey))
    return next
  }
  const ports = createNoopWindowOwnershipPorts()
  world.service.setPorts({
    windows: {
      ...ports.windows,
      isLive: (key) => world.live.has(key),
      isReady: (key) => world.live.has(key),
      listRegisteredWindowKeys: () => [...world.live],
      getDocumentGeneration: (key) => documents.get(key)?.document.doc ?? null,
      openWindow: (req) => {
        world.live.add(req.windowKey)
        openedWindows.push(req.windowKey)
        documents.set(req.windowKey, makeDoc(req.windowKey, `${++nextDocNum}:1`))
        if (options?.holdNewWindowOpenFileReady) {
          openFileReadyGates.set(req.windowKey, Promise.withResolvers<boolean>())
        }
        return true
      },
      waitUntilReady: async (key) => world.live.has(key),
      destroyWindow: (key) => {
        destroyedWindows.push(key)
        world.live.delete(key)
        documents.delete(key)
      },
      focusWindow: (key) => {
        focusedWindows.push(key)
        return true
      },
      requestRelease: async (_key, req) => ({ transferId: req.transferId, heldInput: {} })
    },
    catalog: {
      ...ports.catalog,
      findWorkspaceRow: (_hostId, wsKey) => {
        if (wsKey === WS) {
          return { exists: true, isArchived: false, path: '/repos/w1' }
        }
        if (wsKey === WS2) {
          return { exists: true, isArchived: false, path: '/repos/w2' }
        }
        return { exists: false, isArchived: false }
      }
    }
  })
  const split = new RuntimeSplitWorkspaces({
    ownership: world.service,
    sessionHostOf: (key) => (key === WS || key === WS2 ? 'local' : null),
    readPartition: () => asLoaded(model),
    resolveWorkspace: (key) => (key === WS2 ? WS2_ID : WS_ID),
    apply: async (command, run) => {
      if (command.type === 'renameTabs') {
        return { ok: true, result: {} }
      }
      return writeModel(command, run)
    }
  })
  world.service.setPorts({ layout: { ...ports.layout, ...split.layoutPort() } })
  const { broker, listWindows, openFile, reply } = bindExplicitOpenHarness({
    world,
    split,
    documents,
    focusedWindows,
    windowWatchers,
    openFileReadyGates,
    onOpenFileReadyEntered: (key) => openFileReadyEntered.resolve(key),
    onBeforeCommit: options?.onBeforeCommit,
    onAfterCommit: options?.onAfterCommit,
    onFocusWindow: options?.onFocusWindow,
    prepareMinimizedTargetForNavigation: options?.prepareMinimizedTargetForNavigation
  })
  return {
    world,
    getModel: () => model,
    writeModel,
    childKey,
    childGroup,
    mainDoc,
    childDoc,
    documents,
    replaceDoc,
    openFileReadyGates,
    openFileReadyEntered,
    destroyedWindows,
    focusedWindows,
    openedWindows,
    broker,
    listWindows,
    openFile,
    reply
  }
}
