// Ownership port helpers for pure-client paired servers: tab overview, labels, and server-ID command translation.

import {
  parseExecutionHostId,
  type ExecutionHostId
} from '../../../shared/execution-host/execution-host'
import type { WorkspaceIdentity } from '../../../shared/window-ownership/window-claims'
import {
  getExecutionHostIdFromWorktreeHostIdentity,
  getWorktreeIdFromHostIdentity
} from '../../../shared/worktree/host-qualified-identity'
import type {
  LayoutApplyReply,
  LayoutCommandResult
} from '../../../shared/workspace-layout/workspace-layout-command-types'
import type { WorkspaceLayout } from '../../../shared/workspace-layout/workspace-layout-model'
import {
  tagUnconfirmedApplyReply,
  type GroupLayoutCommand
} from '../window-ownership/window-group-commit'
import { tagUpstreamReplyFrameSeq } from '../terminal/surface/workspace-layout-stream-hydration'
import type { RemoteServerLayoutTransport } from './remote-server-layout-types'
import type { RemoteServerUpstreamSession } from './remote-server-upstream-session'
import {
  capturePreApplyRemoteBaseline,
  reconcileUncertainRemoteApply
} from './remote-server-ownership-reconcile'
import {
  APPLY_SEQ_WAIT_TIMEOUT_MS,
  captureServerToDesktopTabIds,
  confirmEditorOpen,
  hasAtomicMoveTabsCapability,
  hasEmptyGroupsCapability,
  hasRemoteClientCapability,
  prepareServerCommandForApply,
  statusIdentityOf,
  translateOwnershipCommandForServer,
  translateServerResultForDesktop
} from './remote-server-layout-command-translate'

export {
  hasAtomicMoveTabsCapability,
  hasEmptyGroupsCapability,
  hasRemoteClientCapability,
  statusIdentityOf,
  translateOwnershipCommandForServer,
  translateServerResultForDesktop
}

export function environmentIdOfHost(hostId: ExecutionHostId | null | undefined): string | null {
  const parsed = hostId ? parseExecutionHostId(hostId) : null
  return parsed?.kind === 'runtime' ? parsed.environmentId : null
}

export const environmentIdOfWorkspace = (ws: WorkspaceIdentity): string | null =>
  environmentIdOfHost(getExecutionHostIdFromWorktreeHostIdentity(ws))

const vetoedMoves = new WeakMap<RemoteServerUpstreamSession, Set<WorkspaceIdentity>>()

function publishReconciled(
  session: RemoteServerUpstreamSession,
  workspaces: readonly WorkspaceIdentity[]
) {
  const pending = vetoedMoves.get(session)
  if (pending) {
    for (const ws of workspaces) {
      if (pending.has(ws) && session.cache.status === 'live') {
        session.reconcileWorkspaceBeforeFanout(getWorktreeIdFromHostIdentity(ws))
        pending.delete(ws)
      }
    }
  }
  session.fanout.publishOwnerChange(workspaces)
}

export function publishRemoteOwnerChange(
  sessions: ReadonlyMap<string, RemoteServerUpstreamSession>,
  workspaces: readonly WorkspaceIdentity[]
): void {
  if (workspaces.length === 0 || sessions.size === 0) {
    return
  }
  for (const envId of new Set(workspaces.map(environmentIdOfWorkspace))) {
    if (envId) {
      const session = sessions.get(envId)
      if (session) {
        publishReconciled(session, workspaces)
      }
    }
  }
}

export function hasRemoteWorkspaceForRepo(
  sessions: ReadonlyMap<string, RemoteServerUpstreamSession>,
  pureClientEnvs: ReadonlyMap<string, unknown>,
  hostId: ExecutionHostId,
  repoId: string
): boolean {
  const envId = environmentIdOfHost(hostId)
  return Boolean(
    envId &&
    pureClientEnvs.has(envId) &&
    sessions
      .get(envId)
      ?.cache.keys()
      .some((key) => key.startsWith(`${repoId}::`))
  )
}

export {
  buildRemoteWorkspaceTabOverview,
  readRemoteWorkspaceTabOverview,
  remoteTabLabel
} from './remote-server-layout-overview'

export function readRemoteSessionMeta(session: RemoteServerUpstreamSession | undefined) {
  return session
    ? { statusIdentity: session.statusIdentity, epoch: session.cache.epoch, seq: session.cache.seq }
    : null
}

/** Trigger one authoritative snapshot refresh on an already-live session to reconcile unconfirmed transfers. */
export function refreshRemoteSessionSnapshot(
  session: RemoteServerUpstreamSession | undefined,
  reason = 'reconcile uncertain draft transfer'
): boolean {
  return Boolean(
    session &&
    session.cache.status === 'live' &&
    session.cache.hadLiveSnapshot &&
    session.refreshUpstream(reason)
  )
}

export function hasRemoteEmptyGroupsForWorkspace(
  pureClientEnvs: ReadonlyMap<string, unknown>,
  transport: RemoteServerLayoutTransport | null,
  ws: WorkspaceIdentity
): boolean {
  const envId = environmentIdOfWorkspace(ws)
  return Boolean(
    envId &&
    pureClientEnvs.has(envId) &&
    hasEmptyGroupsCapability(transport?.getStatus(envId) ?? null)
  )
}

export function hasRemoteAtomicMoveTabsForWorkspace(
  pureClientEnvs: ReadonlyMap<string, unknown>,
  transport: RemoteServerLayoutTransport | null,
  ws: WorkspaceIdentity
): boolean {
  const envId = environmentIdOfWorkspace(ws)
  return Boolean(
    envId &&
    pureClientEnvs.has(envId) &&
    hasAtomicMoveTabsCapability(transport?.getStatus(envId) ?? null)
  )
}

/** Run an ownership-port group command on the server while holding fanout until commit() updates window shares. */
export async function applyRemoteOwnershipCommand(
  session: RemoteServerUpstreamSession,
  transport: RemoteServerLayoutTransport,
  ws: WorkspaceIdentity,
  command: GroupLayoutCommand,
  commit: (result: LayoutCommandResult, workspace: WorkspaceLayout | undefined) => boolean
): Promise<LayoutApplyReply & { readonly unconfirmed?: true }> {
  const prepared = prepareServerCommandForApply(session, transport, command)
  if (!prepared.ok) {
    return prepared
  }
  const serverCommand = prepared.command
  const workspaceKey = getWorktreeIdFromHostIdentity(ws)
  const baseline = capturePreApplyRemoteBaseline(session, workspaceKey)
  const serverToDesktopTabIds = captureServerToDesktopTabIds(
    session.cache,
    workspaceKey,
    command,
    serverCommand
  )
  const releaseHold = session.fanout.holdWorkspace(workspaceKey)
  let holdReleased = false
  let keepFanoutSuppressed = false
  const veto = (): LayoutApplyReply => {
    const failed = { ok: false, code: 'group_set_changed' } as const
    if (command.type !== 'moveTabs') {
      session.reconcileWorkspaceBeforeFanout(workspaceKey)
      return failed
    }
    // The server already wrote. Retain the release before projecting to the surviving owner.
    keepFanoutSuppressed = true
    const pending = vetoedMoves.get(session) ?? new Set<WorkspaceIdentity>()
    pending.add(ws)
    vetoedMoves.set(session, pending)
    return tagUnconfirmedApplyReply(failed, () => publishReconciled(session, [ws]))
  }
  try {
    const {
      streamGeneration,
      cache: { epoch }
    } = session
    // Ownership commits persist desktop window claims after reply, so the server must save first.
    let reply: LayoutApplyReply | null = null
    try {
      reply = await transport.applyLayout(session.environmentId, serverCommand, {
        durable: true
      })
    } catch {
      reply = null
    }
    if (reply && !reply.ok) {
      return reply
    }
    let confirmed = true
    if (reply && serverCommand.type === 'openEditorTab') {
      confirmed = await confirmEditorOpen(session, serverCommand, reply, streamGeneration, epoch)
    } else if (reply && reply.frameSeq !== undefined) {
      confirmed = await session.waitForSeq(reply.frameSeq, APPLY_SEQ_WAIT_TIMEOUT_MS)
    }
    if (!reply || !confirmed) {
      const reconciled = await reconcileUncertainRemoteApply(
        session,
        transport,
        workspaceKey,
        command,
        baseline,
        reply?.frameSeq
      )
      if (reconciled.outcome === 'committed') {
        if (commit(reconciled.result, reconciled.layout)) {
          holdReleased = true
          releaseHold(false)
          session.fanout.publishOwnerChange([ws])
          return tagUpstreamReplyFrameSeq<LayoutApplyReply>({
            ok: true,
            result: reconciled.result,
            ...(reply?.frameSeq !== undefined ? { frameSeq: reply.frameSeq } : {})
          })
        }
        return veto()
      }
      keepFanoutSuppressed = true
      return tagUnconfirmedApplyReply({ ok: false, code: 'group_set_changed' })
    }
    const desktopResult = translateServerResultForDesktop(
      session.cache,
      workspaceKey,
      reply.result,
      serverToDesktopTabIds
    )
    const updatedLayout = session.cache.desktopLayout(workspaceKey)?.layout
    if (commit(desktopResult, updatedLayout)) {
      holdReleased = true
      releaseHold(false)
      session.fanout.publishOwnerChange([ws])
      return tagUpstreamReplyFrameSeq({ ...reply, result: desktopResult })
    }
    return veto()
  } finally {
    if (!holdReleased) {
      releaseHold(!keepFanoutSuppressed)
    }
  }
}

/** Forward an ownership-validated group command directly to a pure-client paired server. */
export async function applyRemoteDirectCommand(
  session: RemoteServerUpstreamSession,
  transport: RemoteServerLayoutTransport,
  ws: WorkspaceIdentity,
  command: GroupLayoutCommand
): Promise<LayoutApplyReply> {
  const prepared = prepareServerCommandForApply(session, transport, command)
  if (!prepared.ok) {
    return prepared
  }
  const serverCommand = prepared.command
  const workspaceKey = getWorktreeIdFromHostIdentity(ws)
  const serverToDesktopTabIds = captureServerToDesktopTabIds(
    session.cache,
    workspaceKey,
    command,
    serverCommand
  )
  const {
    streamGeneration,
    cache: { epoch }
  } = session
  let reply: LayoutApplyReply | null = null
  try {
    reply = await transport.applyLayout(session.environmentId, serverCommand)
  } catch {
    reply = null
  }
  if (!reply) {
    return tagUnconfirmedApplyReply({ ok: false, code: 'group_set_changed' })
  }
  if (!reply.ok) {
    return reply
  }
  if (
    serverCommand.type === 'openEditorTab' &&
    !(await confirmEditorOpen(session, serverCommand, reply, streamGeneration, epoch))
  ) {
    return tagUnconfirmedApplyReply({ ok: false, code: 'group_set_changed' })
  }
  const result = translateServerResultForDesktop(
    session.cache,
    workspaceKey,
    reply.result,
    serverToDesktopTabIds
  )
  return tagUpstreamReplyFrameSeq({ ...reply, result })
}
