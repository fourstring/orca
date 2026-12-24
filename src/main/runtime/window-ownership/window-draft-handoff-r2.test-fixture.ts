import type { RuntimeHostStatusSnapshot } from '../../../shared/remote-runtime/host-status/runtime-host-status'
import type { RuntimeCapability } from '../../../shared/remote-runtime/protocol/protocol-version'
import {
  LAYOUT_EMPTY_GROUPS_CAPABILITY,
  LAYOUT_INTENTS_RUNTIME_CAPABILITY,
  LAYOUT_REMOTE_CLIENT_CAPABILITY
} from '../../../shared/workspace-layout/published-layout/layout-intents-capability'
import { darkSwitchRuntimeCapabilities } from '../construction/dark-switch-runtime-capabilities'
import { toRuntimeExecutionHostId } from '../../../shared/execution-host/execution-host'
import {
  workspaceIdentityOf,
  type WorkspaceIdentity
} from '../../../shared/window-ownership/window-claims'
import type { ReleaseEditorDraftEntry } from '../../../shared/window-ownership/window-ownership-contracts'
import type { WorkspaceLayoutStreamFrame } from '../../../shared/workspace-layout/published-layout/workspace-layout-stream-frames'
import {
  publishWorkspaceLayout,
  type PublishedWorkspaceLayout
} from '../../../shared/workspace-layout/published-layout/workspace-layout-published'
import { workspaceLayoutModelFromPublished } from '../../../shared/workspace-layout/published-layout/workspace-layout-from-published'
import { applyLayoutCommand } from '../../../shared/workspace-layout/workspace-layout-commands'
import { testContext } from '../../../shared/workspace-layout/commands/workspace-layout-command.test-fixture'
import type {
  LayoutApplyReply,
  LayoutCommand
} from '../../../shared/workspace-layout/workspace-layout-command-types'

export const ENV = 'env-r2-handoff'
export const REMOTE_HOST = toRuntimeExecutionHostId(ENV)
export const WS_KEY = 'repo::/srv/wt'
export const REMOTE_WS: WorkspaceIdentity = workspaceIdentityOf(REMOTE_HOST, WS_KEY)
export const FILE_X = '/srv/wt/doc.ts'
export const FILE_OTHER = '/srv/wt/other.ts'

export function makePublished(g1Tabs: string[], g2Tabs: string[]): PublishedWorkspaceLayout {
  return {
    worktreeId: WS_KEY,
    groups: [
      { id: 'g-1', tabIds: g1Tabs },
      { id: 'g-2', tabIds: g2Tabs }
    ],
    tabs: [
      {
        id: 'tab-keep',
        kind: 'editor',
        entityId: FILE_OTHER,
        executionHostId: 'local',
        createdAt: 1,
        customTitle: null,
        color: null
      },
      {
        id: 'tab-x',
        kind: 'editor',
        entityId: FILE_X,
        executionHostId: 'local',
        createdAt: 2,
        customTitle: null,
        color: null
      },
      {
        id: 'tab-w',
        kind: 'editor',
        entityId: '/srv/wt/tab-w.ts',
        executionHostId: 'local',
        createdAt: 3,
        customTitle: null,
        color: null
      }
    ],
    editorFiles: [
      { filePath: FILE_OTHER, relativePath: 'other.ts', language: 'ts' },
      { filePath: FILE_X, relativePath: 'doc.ts', language: 'ts' },
      { filePath: '/srv/wt/tab-w.ts', relativePath: 'tab-w.ts', language: 'ts' }
    ],
    browserTabs: []
  }
}

export function dirtyRemoteEntry(content: string): ReleaseEditorDraftEntry {
  return {
    kind: 'dirty',
    authority: 'server',
    workspaceIdentity: REMOTE_WS,
    environmentId: ENV,
    executionHostId: REMOTE_HOST,
    worktreeId: WS_KEY,
    filePath: FILE_X,
    relativePath: 'doc.ts',
    language: 'ts',
    mode: 'edit',
    tabIds: ['tab-x'],
    dirtyDraftContent: content,
    lastKnownDiskSignature: 'sig-1'
  }
}

export function makeStatus(opts?: {
  readonly currentLayout?: boolean
  readonly runtimeId?: string
  readonly pairingRevision?: number
  readonly transport?: RuntimeHostStatusSnapshot['transport']
  readonly emptyGroups?: boolean
}): RuntimeHostStatusSnapshot {
  const capabilities: RuntimeCapability[] = [
    LAYOUT_INTENTS_RUNTIME_CAPABILITY,
    LAYOUT_REMOTE_CLIENT_CAPABILITY,
    ...(opts?.currentLayout
      ? darkSwitchRuntimeCapabilities().filter((capability) => capability.startsWith('layout.'))
      : []),
    ...(opts?.emptyGroups ? [LAYOUT_EMPTY_GROUPS_CAPABILITY] : [])
  ]
  return {
    environmentId: ENV,
    pairingRevision: opts?.pairingRevision ?? 1,
    sequence: 1,
    checkedAt: 1,
    verification: 'verified',
    transport: opts?.transport ?? 'ready',
    status: {
      runtimeId: opts?.runtimeId ?? 'rt-1',
      capabilities,
      rendererGraphEpoch: 1,
      graphStatus: 'ready',
      authoritativeWindowId: null,
      liveTabCount: 0,
      liveLeafCount: 0
    }
  }
}

export function remoteFoldScenario() {
  const initial = makePublished(['tab-keep', 'tab-x'], ['tab-w'])
  const original = initial.tabs.find((tab) => tab.id === 'tab-x')!
  for (const id of ['copy-1', 'copy-2']) {
    initial.groups.push({ id: `g-${id}`, tabIds: [id] })
    initial.tabs.push({ ...original, id })
  }
  let server = workspaceLayoutModelFromPublished('local', { [WS_KEY]: initial })
  const snapshot = (): WorkspaceLayoutStreamFrame => ({
    type: 'snapshot',
    epoch: 'ep-1',
    seq: 2,
    workspaces: [
      { key: WS_KEY, layout: publishWorkspaceLayout(server.workspaces[WS_KEY]!, 'local') }
    ]
  })
  return {
    initial,
    snapshot,
    groups: () => server.workspaces[WS_KEY]?.groups,
    onApply: async (
      command: LayoutCommand,
      { emit }: { emit: (frame: WorkspaceLayoutStreamFrame) => void }
    ): Promise<LayoutApplyReply> => {
      const applied = applyLayoutCommand(server, command, testContext())
      if (!applied.ok) {
        return applied
      }
      server = applied.model
      emit(snapshot())
      return { ok: true, result: applied.result, frameSeq: 2 }
    }
  }
}
