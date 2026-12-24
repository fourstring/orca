// Runtime live-parent probes and partition checks supporting worker-source-anchor.ts.

import { LOCAL_EXECUTION_HOST_ID } from '../../../../../../../../shared/execution-host/execution-host'
import {
  paneSessionPartition,
  TEAMMATE_HOMES_SESSION_PARTITION,
  type WorkspaceSessionPartitionId
} from '../../../../../../../../shared/workspace-session/teammate-homes-session-partition'
import {
  isPersonWorkspaceKey,
  physicalWorkspaceOf
} from '../../../../../../../../shared/workspace/identity/person-workspace-key'
import {
  isTerminalLeafId,
  makePaneKey,
  parsePaneKey
} from '../../../../../../../../shared/workspace-layout/stable-pane-id'
import { structuredAgentSessionTabId } from '../../../../../../../../shared/agent-session/view/structured-agent-session-projection'
import { getExecutionHostIdFromWorktreeHostIdentity } from '../../../../../../../../shared/worktree/host-qualified-identity'
import type { VerifiedSourceGroupAnchor } from '../../../../../../../persistence/terminal-topology/pane-admission/source-group-anchor'
import { personTabListOf } from '../../../../../../session-tabs/person/person-workspace-target'
import { chatTabId } from '../../../../../../session-tabs/chat/agent-session-tab-layout'
import type { OrcaRuntimeService } from '../../../../../../orca-runtime'
import { OrchestrationError } from '../../../../../../orchestration/orchestration-error'
import {
  readAgentSessionRecordStore,
  resolveLineageRunningSession
} from '../../../../../../orchestration/addressing/session-lineage/structured-session-lineage'
import type { OrchestrationCompatibilityTerminalAuthority } from '../../../../../../orchestration/terminal-authority/orchestration-compatibility-authority'
import type { OrchestrationDb } from '../../../../../../orchestration/db/orchestration-db'
import {
  hostScopesEqual,
  isOriginallyTablessBotBackgroundSession
} from './worker-source-anchor-facts'

export type LiveTerminalParent = {
  readonly handle: string
  readonly ptyId: string
  readonly leafId: string
  readonly tabId: string
  readonly processIncarnation: string
  readonly hostScope: OrchestrationCompatibilityTerminalAuthority['hostScope']
  readonly list: string
  readonly physicalWorkspaceId: string
  readonly partition: WorkspaceSessionPartitionId
}

export function buildTerminalSourceAnchor(
  runtime: OrcaRuntimeService,
  parent: LiveTerminalParent,
  expectedPartition: WorkspaceSessionPartitionId,
  expectedList: string
): VerifiedSourceGroupAnchor {
  return {
    resolveLiveParent: () => {
      const expected = {
        expectedPtyId: parent.ptyId,
        expectedLeafId: parent.leafId,
        expectedIncarnation: parent.processIncarnation,
        expectedHostScope: parent.hostScope
      }
      let live = readLiveTerminalParent(runtime, parent.handle, expected)
      if (!live) {
        const reminted = runtime.getTerminalHandleForPaneKey(
          makePaneKey(parent.tabId, parent.leafId)
        )
        if (reminted && reminted !== parent.handle) {
          live = readLiveTerminalParent(runtime, reminted, expected)
        }
      }
      if (!live || live.list !== expectedList || live.partition !== expectedPartition) {
        return null
      }
      return { kind: 'terminal', leafId: live.leafId, ptyId: live.ptyId, tabId: live.tabId }
    },
    initialParent: {
      kind: 'terminal',
      leafId: parent.leafId,
      ptyId: parent.ptyId,
      tabId: parent.tabId
    },
    expectedPartition,
    expectedList
  }
}

export function readLiveTerminalParent(
  runtime: OrcaRuntimeService,
  handle: string,
  expected: {
    expectedPaneKey?: string
    expectedPtyId?: string
    expectedLeafId?: string
    expectedIncarnation?: string
    expectedHostScope?: OrchestrationCompatibilityTerminalAuthority['hostScope']
  }
): LiveTerminalParent | null {
  const authority = runtime.getOrchestrationDispatchAuthority(handle)
  if (!authority || !authority.ptyId || !authority.paneKey || !authority.processIncarnation) {
    return null
  }
  if (
    expected.expectedHostScope &&
    !hostScopesEqual(authority.hostScope, expected.expectedHostScope)
  ) {
    return null
  }
  if (expected.expectedPaneKey && authority.paneKey !== expected.expectedPaneKey) {
    return null
  }
  if (expected.expectedPtyId && authority.ptyId !== expected.expectedPtyId) {
    return null
  }
  if (
    expected.expectedIncarnation &&
    authority.processIncarnation !== expected.expectedIncarnation
  ) {
    return null
  }
  const parsed = parsePaneKey(authority.paneKey)
  if (!parsed || !isTerminalLeafId(parsed.leafId)) {
    return null
  }
  if (expected.expectedLeafId && parsed.leafId !== expected.expectedLeafId) {
    return null
  }
  const connectionId = authority.hostScope.kind === 'ssh' ? authority.hostScope.targetId : null
  const list = authority.worktreeId
  const partition = paneSessionPartition(list, connectionId) ?? LOCAL_EXECUTION_HOST_ID
  return {
    handle,
    ptyId: authority.ptyId,
    leafId: parsed.leafId,
    tabId: parsed.tabId,
    processIncarnation: authority.processIncarnation,
    hostScope: authority.hostScope,
    list,
    physicalWorkspaceId: physicalWorkspaceOf(list),
    partition
  }
}

export function hasRuntimeWorkspaceStore(runtime: OrcaRuntimeService): boolean {
  try {
    const store = runtime.requireStore()
    return (
      typeof store.applyLayoutCommand === 'function' &&
      typeof store.getWorkspaceSession === 'function'
    )
  } catch {
    return false
  }
}

export function resolveTargetPartition(
  runtime: OrcaRuntimeService,
  targetList: string,
  worktreeId: string,
  hasStore: boolean
): WorkspaceSessionPartitionId {
  if (isPersonWorkspaceKey(targetList)) {
    return TEAMMATE_HOMES_SESSION_PARTITION
  }
  if (hasStore) {
    const hostId = getExecutionHostIdFromWorktreeHostIdentity(
      runtime.resolveWorkspaceIdentity(worktreeId)
    )
    if (hostId) {
      return hostId
    }
  }
  return LOCAL_EXECUTION_HOST_ID
}

export function parentUnverifiableError(reason: string): OrchestrationError {
  return new OrchestrationError(
    'worker_parent_unverifiable',
    `The parent terminal or chat for this worker could not be verified (${reason}). No worker was started.`,
    { effectsApplied: false, reason }
  )
}

export function resolveSessionSourceAnchor(args: {
  runtime: OrcaRuntimeService
  db: OrchestrationDb
  seedSessionId: string
  knownWorkspaceId: string | undefined
  worktreeId: string
  targetList: string
  targetPartition: WorkspaceSessionPartitionId
  hasStore: boolean
  requireSourceAnchor?: boolean
}):
  | { readonly kind: 'none' }
  | { readonly kind: 'anchored'; readonly anchor: VerifiedSourceGroupAnchor }
  | { readonly kind: 'refused'; readonly error: OrchestrationError } {
  const {
    runtime,
    seedSessionId,
    knownWorkspaceId,
    worktreeId,
    targetList,
    targetPartition,
    hasStore
  } = args
  const running = resolveLineageRunningSession(readAgentSessionRecordStore(), seedSessionId)
  if (running.kind !== 'here') {
    return hasStore && knownWorkspaceId === worktreeId
      ? { kind: 'refused', error: parentUnverifiableError('session_lineage_unverifiable') }
      : { kind: 'none' }
  }
  if (running.record.location.workspaceId !== worktreeId) {
    return { kind: 'none' }
  }
  if (running.record.purpose === 'inline-chat') {
    return hasStore
      ? { kind: 'refused', error: parentUnverifiableError('inline_chat_has_no_tab') }
      : { kind: 'none' }
  }
  const parentPerson = runtime.chatTabPersonOf(running.sessionId)
  if (parentPerson === 'no-one') {
    return { kind: 'none' }
  }
  const parentList = personTabListOf(
    runtime.bots.list(),
    running.record.location.workspaceId,
    parentPerson
  )
  const parentPartition = paneSessionPartition(parentList, null) ?? LOCAL_EXECUTION_HOST_ID
  if (parentList !== targetList || parentPartition !== targetPartition) {
    return { kind: 'none' }
  }
  if (!hasStore) {
    return { kind: 'none' }
  }
  if (
    isOriginallyTablessBotBackgroundSession({
      runtime,
      db: args.db,
      sessionId: running.sessionId,
      worktreeId,
      targetList,
      requireSourceAnchor: args.requireSourceAnchor
    })
  ) {
    return { kind: 'none' }
  }
  const pinnedSessionId = running.sessionId
  const tabIdOf = (sessionId: string) =>
    isPersonWorkspaceKey(targetList) ? structuredAgentSessionTabId(sessionId) : chatTabId(sessionId)
  return {
    kind: 'anchored',
    anchor: {
      resolveLiveParent: () => {
        const now = resolveLineageRunningSession(readAgentSessionRecordStore(), pinnedSessionId)
        if (
          now.kind !== 'here' ||
          now.sessionId !== pinnedSessionId ||
          now.record.purpose === 'inline-chat' ||
          now.record.location.workspaceId !== worktreeId
        ) {
          return null
        }
        const personNow = runtime.chatTabPersonOf(pinnedSessionId)
        if (
          personNow === 'no-one' ||
          personTabListOf(runtime.bots.list(), worktreeId, personNow) !== targetList
        ) {
          return null
        }
        return {
          kind: 'agent-session' as const,
          entityId: pinnedSessionId,
          tabId: tabIdOf(pinnedSessionId)
        }
      },
      initialParent: {
        kind: 'agent-session',
        entityId: pinnedSessionId,
        tabId: tabIdOf(pinnedSessionId)
      },
      expectedPartition: targetPartition,
      expectedList: targetList
    }
  }
}
