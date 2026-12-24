import { expect } from 'vitest'
import { LOCAL_EXECUTION_HOST_ID } from '../../../shared/execution-host/execution-host'
import {
  MAIN_WINDOW_KEY,
  projectIdentityOf,
  workspaceIdentityOf
} from '../../../shared/window-ownership/window-claims'
import { wt } from '../../../shared/window-ownership/window-ownership.test-fixture'
import {
  build,
  testContext,
  WS
} from '../../../shared/workspace-layout/commands/workspace-layout-command.test-fixture'
import { applyLayoutCommand } from '../../../shared/workspace-layout/workspace-layout-commands'
import type { WorkspaceLayoutModel } from '../../../shared/workspace-layout/workspace-layout-model'
import '../../../shared/workspace-layout/persistence/workspace-layout-save'
import { RuntimeSplitWorkspaces } from './runtime-split-workspace-layout'
import { WindowOwnershipService } from './window-ownership'
import type { WindowOwnershipPorts } from './window-ownership-ports'
export const HOST = LOCAL_EXECUTION_HOST_ID
export const WS_ID = workspaceIdentityOf(HOST, WS)
export const REPO = WS.split('::')[0]!

type Observation = {
  readonly at: string
  readonly ownerOfB: string
  readonly groups: number
  readonly holderOfB: string | undefined
}

/** The runtime's split-workspace entry points over the service (its stream reads are not used here). */
export function runtimeSplitWorkspaces(ownership: WindowOwnershipService): RuntimeSplitWorkspaces {
  return new RuntimeSplitWorkspaces({
    ownership,
    sessionHostOf: () => null,
    readPartition: () => null,
    resolveWorkspace: () => WS_ID,
    apply: async () => ({ ok: false, code: 'invalid_params' })
  })
}

/** Fake windows and PTY holders around the real service and real layout commands (the layout port). */
export function harness(
  options: {
    readySucceeds?: boolean
    heldInput?: Record<string, string>
    /** A holder move fails (its window is gone), so the ownership commit fails inside the write. */
    ptyMoveFails?: boolean
    /** Commands after the three terminal tabs a, b and c. */
    more?: (model: WorkspaceLayoutModel) => Parameters<typeof build>[1]
    extraRows?: readonly ReturnType<typeof wt>[]
    isBotHomeTab?: WindowOwnershipPorts['catalog']['isBotHomeTab']
    isArchived?: () => boolean
  } = {}
) {
  const context = testContext()
  const built = build(context, [
    { type: 'createTerminalTab', workspace: WS },
    { type: 'createTerminalTab', workspace: WS },
    { type: 'createTerminalTab', workspace: WS }
  ])
  const [a, b, c] = [0, 1, 2].map((index) => built.results[index]!.tabId!)
  if (!a || !b || !c) {
    throw new Error('expected three terminal tabs')
  }
  const extra = options.more ? build(context, options.more(built.model), built.model) : undefined
  let model: WorkspaceLayoutModel = extra?.model ?? built.model
  /** The layout a write is committing; the oracle sees it, the service's reads still see `model`. */
  let writing: WorkspaceLayoutModel | null = null
  const live = new Set<string>([MAIN_WINDOW_KEY])
  const holders = new Map<string, string>()
  const held: { ptyId: string; to: string; text?: string }[] = []
  const releases: { windowKey: string; tabIds?: readonly string[] }[] = []
  const observations: Observation[] = []
  const destroyed: string[] = []
  const closed: string[] = []
  const focused: string[] = []
  let service!: WindowOwnershipService
  const observe = (at: string) =>
    observations.push({
      at,
      ownerOfB: service.groups.ownerOfTab(WS_ID, b),
      groups: (writing ?? model).workspaces[WS]!.groups.length,
      holderOfB: holders.get('pty-b')
    })
  const ports: WindowOwnershipPorts = {
    windows: {
      isLive: (key) => live.has(key),
      isReady: (key) => live.has(key),
      openWindow: (request) => {
        if (options.readySucceeds !== false) {
          live.add(request.windowKey)
        }
        return true
      },
      waitUntilReady: async (key) => live.has(key),
      destroyWindow: (key) => {
        destroyed.push(key)
        live.delete(key)
      },
      closeWindow: (key) => {
        closed.push(key)
        live.delete(key)
      },
      focusWindow: (key) => {
        focused.push(key)
        return true
      },
      requestRelease: async (windowKey, request) => {
        releases.push({ windowKey, ...(request.tabIds ? { tabIds: request.tabIds } : {}) })
        observe('quiesce')
        const heldInput = Object.fromEntries(
          Object.entries(options.heldInput ?? {}).map(([ptyId, data]) => [
            ptyId,
            [{ data, inputKind: 'driving' as const }]
          ])
        )
        return { transferId: request.transferId, heldInput }
      },
      notifyReleaseAborted: () => {},
      broadcastChanged: () => observe('broadcast'),
      sendMoved: () => {},
      sendMoveFailed: () => {},
      getBounds: () => null,
      listRegisteredWindowKeys: () => [...live]
    },
    ptys: {
      movePtyToWindow: (ptyId, to, segments) => {
        if (options.ptyMoveFails) {
          return false
        }
        holders.set(ptyId, to)
        const text = segments?.map((segment) => segment.data).join('')
        held.push({ ptyId, to, ...(text ? { text } : {}) })
        observe(`move:${ptyId}`)
        return true
      },
      bindPtyToWindow: (ptyId, to) => {
        holders.set(ptyId, to)
      },
      clearPtyHolder: (ptyId) => {
        holders.delete(ptyId)
      }
    },
    layout: {
      publishOwnerChange: () => observe('publish'),
      readWorkspace: (ws) => model.workspaces[ws.slice(ws.indexOf('|') + 1)],
      hasLayoutPartition: () => true,
      // Main's write, as the real stream does it: reads still see the old layout while the ownership
      // commit runs inside the write, a failed commit vetoes it, and an unchanged layout skips it.
      applyInCommit: async (_ws, command, commit, visibility) => {
        const applied = applyLayoutCommand(model, command, { ...context, visibility })
        if (!applied.ok) {
          return { ok: false, code: applied.code }
        }
        if (applied.model === model) {
          return { ok: true, result: applied.result }
        }
        writing = applied.model
        const committed = commit(applied.result, applied.model.workspaces[WS])
        writing = null
        if (!committed) {
          return { ok: false, code: 'group_set_changed' }
        }
        model = applied.model
        observe('frame')
        return { ok: true, result: applied.result }
      }
    },
    persistence: { setWindowPayload: () => {}, clearWindowPayload: () => {} },
    catalog: {
      getMembershipInput: () => ({
        rows: [
          wt(WS, REPO, { isArchived: options.isArchived?.() ?? false }),
          ...(options.extraRows ?? [])
        ]
      }),
      getRestoreCatalogSnapshot: () => ({
        registeredProjects: new Set([projectIdentityOf(HOST, REPO)]),
        existingFolderWorkspaces: new Set()
      }),
      hasProject: () => true,
      findWorkspaceRow: () => ({ exists: true, isArchived: options.isArchived?.() ?? false }),
      getMainActiveWorkspace: () => ({ hostId: HOST, workspaceKey: WS }),
      getMainActiveRepoId: () => REPO,
      ...(options.isBotHomeTab ? { isBotHomeTab: options.isBotHomeTab } : {})
    }
  }
  service = new WindowOwnershipService(ports)
  service.groups.resolveLayoutWorkspace = () => WS_ID
  const layout = () => model.workspaces[WS]!
  const groupOf = (tabId: string) => layout().groups.find((g) => g.tabOrder.includes(tabId))!.id
  const popOut = async (tabId: string) => {
    const result = await service.groups.claimTab(
      { kind: 'tab', hostId: HOST, workspaceKey: WS, tabId },
      'new-window',
      { cause: 'user' }
    )
    if (!result.ok) {
      throw new Error(result.code)
    }
    return result.windowKey
  }
  /** J1/J2/J3: shares cover each group once; every bound PTY is held by its tab's window. */
  const assertInvariants = () => {
    const windows = [MAIN_WINDOW_KEY, ...service.claimsSnapshot().claims.map((e) => e.windowKey)]
    const drawn = windows.flatMap((key) => {
      const share = service.shareOf(key, WS_ID)
      if (share.kind === 'all') {
        return layout().groups.map((g) => g.id)
      }
      return share.kind === 'groups' ? [...share.groupIds] : []
    })
    expect([...drawn].sort()).toEqual(
      layout()
        .groups.map((g) => g.id)
        .sort()
    )
    for (const [ptyId, holder] of holders) {
      expect(holder).toBe(service.groups.ownerOfPty(ptyId))
    }
  }
  /** A plain layout write from outside the service (another window, a phone). */
  const write = (command: Parameters<typeof applyLayoutCommand>[1]) => {
    const applied = applyLayoutCommand(model, command, context)
    if (!applied.ok) {
      throw new Error(applied.code)
    }
    model = applied.model
    return applied.result
  }
  return {
    service,
    write,
    extraTabIds: extra?.results.map((result) => result.tabId) ?? [],
    a,
    b,
    c,
    live,
    holders,
    held,
    releases,
    observations,
    destroyed,
    closed,
    focused,
    layout,
    removeWorkspace: () => {
      const { [WS]: _gone, ...rest } = model.workspaces
      model = { ...model, workspaces: rest }
    },
    groupOf,
    popOut,
    assertInvariants
  }
}
