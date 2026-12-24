import type { AgentStatusEntry } from '../../../../../shared/agent-status/contracts/agent-status-types'
import {
  toRuntimeExecutionHostId,
  type ExecutionHostId
} from '../../../../../shared/execution-host/execution-host'
import type { DiffComment } from '../../../../../shared/file-review/diff-comment-types'
import {
  runtimeEnvironmentStatusFromSnapshot,
  type RuntimeEnvironmentStatus,
  type RuntimeHostStatusSnapshot
} from '../../../../../shared/remote-runtime/host-status/runtime-host-status'
import type { RuntimeCapability } from '../../../../../shared/remote-runtime/protocol/protocol-version'
import { toRemoteRuntimePtyId } from '../../../../../shared/remote-runtime/remote-runtime-pty-id'
import {
  workspaceIdentityOf,
  type WindowOwnershipSnapshot
} from '../../../../../shared/window-ownership/window-claims'
import type { Tab } from '../../../../../shared/workspace-layout/tab-groups/tab-types'
import type { TerminalTab } from '../../../../../shared/workspace-layout/terminal-tab-types'
import { setWindowOwnershipSnapshot } from '@/lib/workspace/ownership/window-ownership-client'
import { replaceRuntimeEnvironmentRevisions } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { provideServerLayoutApplyRoutes } from '@/runtime/workspace-layout/server/server-layout-apply-routes'
import { useAppStore } from '@/store/index'
import { acceptedAgentStatuses } from '@/store/slices/agent-status/status-ownership/accepted-agent-statuses'
import type { AppState } from '@/store/types'
import {
  ENV_ID,
  HOST_ID,
  WORKTREE_ID,
  WINDOW_KEY,
  GROUP_ID,
  OTHER_GROUP_ID,
  CHAT_TAB_ID,
  CHAT_SESSION_ID,
  DESKTOP_TERM_TAB_ID,
  GHOST_TERM_TAB_ID,
  LEAF_1,
  LEAF_2,
  LEAF_GHOST,
  HANDLE_1,
  HANDLE_2,
  DISPLAY,
  makeStatus,
  FULL_CAPABILITIES,
  makeStatusEntry,
  makeRepo,
  makeWorktree
} from './window-note-test-data'

let stopRoute: (() => void) | null = null

const makeTab = (
  id: string,
  entityId: string,
  groupId: string,
  contentType: Tab['contentType'],
  label: string,
  agentSessionAgent?: Tab['agentSessionAgent'],
  hostId: ExecutionHostId = HOST_ID,
  customLabel: string | null = null
): Tab => ({
  id,
  entityId,
  groupId,
  worktreeId: WORKTREE_ID,
  executionHostId: hostId,
  contentType,
  label,
  customLabel,
  color: null,
  sortOrder: 0,
  createdAt: 10,
  ...(agentSessionAgent ? { agentSessionAgent } : {})
})

const makeTerminalTab = (
  id: string,
  ptyId: string,
  title: string,
  customTitle: string | null = null
): TerminalTab => ({
  id,
  ptyId,
  worktreeId: WORKTREE_ID,
  title,
  customTitle,
  color: null,
  sortOrder: 1,
  createdAt: 20,
  launchAgent: 'codex'
})

type SeedOptions = {
  notes: readonly DiffComment[]
  environmentId?: string
  capabilities?: readonly RuntimeCapability[]
  runtimeId?: string
  pairingRevision?: number
  parentCapabilities?: readonly RuntimeCapability[]
  parentPairingRevision?: number
  parentRetired?: boolean
  agentStatuses?: ReadonlyMap<string, AgentStatusEntry>
  runtimePaneTitlesByTabId?: Record<string, Record<number, string>>
  chatLabel?: string
  chatCustomLabel?: string | null
  terminalTitle?: string
  terminalCustomTitle?: string | null
  includeGhostTerminal?: boolean
  backgroundActive?: boolean
}

export function seedPairedWorkspace(options: SeedOptions): void {
  const envId = options.environmentId ?? ENV_ID
  const hostId = toRuntimeExecutionHostId(envId)
  const workspaceIdentity = workspaceIdentityOf(hostId, WORKTREE_ID)
  const pty1 = toRemoteRuntimePtyId(HANDLE_1, envId)
  const pty2 = toRemoteRuntimePtyId(HANDLE_2, envId)
  const runtimeId = options.runtimeId ?? DISPLAY.server.runtimeId
  const pairingRevision = options.pairingRevision ?? DISPLAY.server.pairingRevision
  const status = makeStatus(runtimeId, options.capabilities ?? FULL_CAPABILITIES)
  const statusEntry = runtimeEnvironmentStatusFromSnapshot({
    environmentId: envId,
    pairingRevision,
    sequence: 1,
    checkedAt: 100,
    status,
    verification: 'verified',
    transport: 'ready'
  })
  const statusMap = new Map<string, RuntimeEnvironmentStatus>([[envId, statusEntry]])
  if (envId !== ENV_ID) {
    const parentSnapshot: RuntimeHostStatusSnapshot = {
      environmentId: ENV_ID,
      pairingRevision: options.parentPairingRevision ?? pairingRevision,
      sequence: 1,
      checkedAt: 100,
      status: makeStatus('rt-parent-1', options.parentCapabilities ?? []),
      verification: 'verified',
      transport: 'ready'
    }
    if (options.parentRetired) {
      parentSnapshot.retired = true
    }
    statusMap.set(ENV_ID, runtimeEnvironmentStatusFromSnapshot(parentSnapshot))
  }
  replaceRuntimeEnvironmentRevisions([{ id: ENV_ID, createdAt: 1, pairingRevision }])
  stopRoute?.()
  stopRoute = provideServerLayoutApplyRoutes(envId, (wtId) =>
    wtId === WORKTREE_ID
      ? {
          environmentId: envId,
          editorServer: {
            environmentId: envId,
            pairingRevision,
            runtimeId,
            epoch: DISPLAY.server.epoch
          },
          serverTabId: (id) => id,
          desktopTabId: (id) => id,
          redraw: () => {}
        }
      : null
  )
  const ownedUnified: Tab[] = [
    makeTab(
      CHAT_TAB_ID,
      CHAT_SESSION_ID,
      GROUP_ID,
      'agent-session',
      options.chatLabel ?? 'Claude Review',
      'claude',
      hostId,
      options.chatCustomLabel ?? null
    ),
    makeTab(
      DESKTOP_TERM_TAB_ID,
      DESKTOP_TERM_TAB_ID,
      GROUP_ID,
      'terminal',
      options.terminalTitle ?? 'Codex Terminal',
      undefined,
      hostId
    ),
    makeTab(
      'main-chat',
      'main-session',
      OTHER_GROUP_ID,
      'agent-session',
      'Main Chat',
      'claude',
      hostId
    )
  ]
  const ownedTermTabs: TerminalTab[] = [
    makeTerminalTab(
      DESKTOP_TERM_TAB_ID,
      pty1,
      options.terminalTitle ?? 'Codex Terminal',
      options.terminalCustomTitle ?? null
    )
  ]
  const group2Order = [CHAT_TAB_ID, DESKTOP_TERM_TAB_ID]
  const ptyIdsByTabId: Record<string, string[]> = { [DESKTOP_TERM_TAB_ID]: [pty1, pty2] }
  const terminalLayoutsByTabId: AppState['terminalLayoutsByTabId'] = {
    [DESKTOP_TERM_TAB_ID]: {
      root: {
        type: 'split',
        direction: 'vertical',
        first: { type: 'leaf', leafId: LEAF_1 },
        second: { type: 'leaf', leafId: LEAF_2 }
      },
      activeLeafId: options.backgroundActive ? LEAF_2 : LEAF_1,
      expandedLeafId: null,
      ptyIdsByLeafId: { [LEAF_1]: pty1, [LEAF_2]: pty2 }
    }
  }
  if (options.includeGhostTerminal) {
    const ghostPty = toRemoteRuntimePtyId('ghost-handle', envId)
    ownedUnified.push(
      makeTab(
        GHOST_TERM_TAB_ID,
        GHOST_TERM_TAB_ID,
        GROUP_ID,
        'terminal',
        'Ghost Terminal',
        undefined,
        hostId
      )
    )
    ownedTermTabs.push(makeTerminalTab(GHOST_TERM_TAB_ID, ghostPty, 'Ghost Terminal'))
    group2Order.push(GHOST_TERM_TAB_ID)
    ptyIdsByTabId[GHOST_TERM_TAB_ID] = [ghostPty]
    terminalLayoutsByTabId[GHOST_TERM_TAB_ID] = {
      root: { type: 'leaf', leafId: LEAF_GHOST },
      activeLeafId: LEAF_GHOST,
      expandedLeafId: null,
      ptyIdsByLeafId: { [LEAF_GHOST]: ghostPty }
    }
  }
  const defaultStatuses = new Map<string, AgentStatusEntry>([
    makeStatusEntry(DESKTOP_TERM_TAB_ID, LEAF_1, 'codex', 'done', 'Fix tests'),
    makeStatusEntry(DESKTOP_TERM_TAB_ID, LEAF_2, 'claude', 'done', 'Review PR'),
    ...(options.includeGhostTerminal
      ? [makeStatusEntry(GHOST_TERM_TAB_ID, LEAF_GHOST, 'codex', 'done', 'Exited ghost')]
      : [])
  ])
  const ownershipSnapshot: WindowOwnershipSnapshot = {
    claims: [
      {
        windowKey: WINDOW_KEY,
        claims: [{ kind: 'group', hostId, workspaceKey: WORKTREE_ID, groupId: GROUP_ID }]
      }
    ],
    ownerByWorkspace: {},
    splitByWorkspace: {
      [workspaceIdentity]: [
        { windowKey: WINDOW_KEY, tabIds: group2Order, agentSessionIds: [CHAT_SESSION_ID] }
      ]
    }
  }
  setWindowOwnershipSnapshot(ownershipSnapshot, { hydrated: true })
  useAppStore.setState({
    activeWorktreeId: options.backgroundActive ? 'other-worktree' : WORKTREE_ID,
    activeTabId: options.backgroundActive ? 'other-tab' : CHAT_TAB_ID,
    activeTabType: 'agent-session',
    repos: [makeRepo(hostId)],
    worktreesByRepo: { 'repo-1': [makeWorktree(hostId, envId, options.notes)] },
    groupsByWorktree: {
      [WORKTREE_ID]: [
        {
          id: OTHER_GROUP_ID,
          worktreeId: WORKTREE_ID,
          activeTabId: 'main-chat',
          tabOrder: ['main-chat']
        },
        {
          id: GROUP_ID,
          worktreeId: WORKTREE_ID,
          activeTabId: options.backgroundActive ? CHAT_TAB_ID : DESKTOP_TERM_TAB_ID,
          tabOrder: group2Order
        }
      ]
    },
    unifiedTabsByWorktree: { [WORKTREE_ID]: ownedUnified },
    tabsByWorktree: { [WORKTREE_ID]: ownedTermTabs },
    terminalLayoutsByTabId,
    ptyIdsByTabId,
    runtimePaneTitlesByTabId: options.runtimePaneTitlesByTabId ?? {},
    agentStatusByPaneKey: acceptedAgentStatuses(options.agentStatuses ?? defaultStatuses),
    runtimeStatusByEnvironmentId: statusMap,
    removedRuntimeEnvironmentIds: new Set<string>(),
    deleteStateByWorktreeId: {},
    wslHostStatuses: {}
  })
}

export function disposePairedWorkspaceRoute(): void {
  stopRoute?.()
  stopRoute = null
}
