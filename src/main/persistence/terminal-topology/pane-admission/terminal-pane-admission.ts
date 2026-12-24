// Persist runtime pane membership before spawning through the same layout model used by client commands.

import { randomUUID } from 'node:crypto'
import type { WorkspaceSessionPartitionId } from '../../../../shared/workspace-session/teammate-homes-session-partition'
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import { locatePane } from '../../../../shared/workspace-layout/commands/workspace-layout-command-steps'
import type {
  CommandOf,
  LayoutApplyOutcome,
  LayoutCommand,
  LayoutContext,
  LayoutEffects,
  LayoutRefusalCode
} from '../../../../shared/workspace-layout/workspace-layout-command-types'
import { applyLayoutCommand } from '../../../../shared/workspace-layout/workspace-layout-commands'
import type { LoadedWorkspaceLayout } from '../../../../shared/workspace-layout/persistence/workspace-layout-load-types'
import { nameBasedLoadContext } from '../../../../shared/workspace-layout/persistence/workspace-layout-minted-ids'
import {
  paneKeyOf,
  type WorkspaceLayoutModel
} from '../../../../shared/workspace-layout/workspace-layout-model'
import { saveWorkspaceLayout } from '../../../../shared/workspace-layout/persistence/workspace-layout-save'
import { recordCleanCommittedSlice } from './committed-slice-projection'
import {
  followRemoteSessionAfterPaneClose,
  followRemoteSessionAfterPaneDetach
} from '../pane-moves/pane-remote-session-follow'
import { noteSlicedSessionPatch } from '../../../../shared/workspace-layout/persistence/workspace-layout-session-refs-cache'
import { closedIds, heldTabAdmission, takenIds } from './held-tab-pane-admission'
import { loadPaneChange, replacedWorkspaces, touchedRecords } from './pane-admission-change'
import {
  loadLayoutCommand,
  pruneClosedTabTombstonesForCommand,
  slicedRecords,
  withSliceViews
} from './layout-command-slice'
import {
  heldLayoutLoadContext,
  heldLayoutOfModel,
  type PartitionHeldLayout
} from '../../loading-store/workspace-sessions/held-layouts'
import {
  oracleMintId,
  oracleMintLeafId,
  oracleNow,
  runWithSlicedOracle,
  shouldStartSlicedOracle
} from './sliced-command-load-oracle'
import {
  resolveAnchoredSourceGroup,
  sourceAnchorSliceIds,
  type VerifiedSourceGroupAnchor
} from './source-group-anchor'

export type TerminalPaneAdmission =
  | (CommandOf<'createTerminalTab'> & {
      tabId: string
      leafId: string
      /** Main-internal verified parent anchor; re-evaluated inside commit lock and refused if missing/stale. */
      sourceAnchor?: VerifiedSourceGroupAnchor
    })
  | (CommandOf<'splitPane'> & { newLeafId: string })

/** exists attaches without rewriting layout. */
export type TerminalPaneAdmissionOutcome =
  | 'admitted'
  | 'exists'
  | 'source_parent_unavailable'
  | LayoutRefusalCode

/** Null session means unchanged; views remain in memory. */
export type PaneLayoutChange<T> = {
  value: T
  session: WorkspaceSessionState | null
  views?: PartitionHeldLayout
  /** Run after persistence; never expose effects in replies. */
  effects?: LayoutEffects
  /** The workspaces whose layout the change replaced; absent means any. */
  workspaces?: ReadonlySet<string>
  /** The layout after the command, for in-write observers (window ownership commits). */
  model?: WorkspaceLayoutModel
}

/** Runtime facts unavailable from stored layout. */
export type LayoutLiveContext = Pick<
  LayoutContext,
  'isBindingLive' | 'retiresBinding' | 'visibility' | 'isStartConsumed' | 'leadChatOf'
>

function applyPaneMutation(
  hostId: WorkspaceSessionPartitionId,
  loaded: LoadedWorkspaceLayout,
  sliced: boolean,
  command: LayoutCommand,
  write: (after: WorkspaceSessionState) => WorkspaceSessionState | null
): PaneLayoutChange<LayoutApplyOutcome> {
  let committedModel: WorkspaceLayoutModel | null = null
  const change = applyToSession(loaded, command, false, {}, (after, model) => {
    committedModel = model
    return write(after)
  })
  if (sliced) {
    recordCleanCommittedSlice(
      change.session,
      hostId,
      Object.keys(loaded.layout.workspaces),
      committedModel
    )
  }
  return change
}

export function admitPaneToSession(
  hostId: WorkspaceSessionPartitionId,
  session: WorkspaceSessionState,
  admission: TerminalPaneAdmission
): PaneLayoutChange<TerminalPaneAdmissionOutcome> {
  if (
    (import.meta.env.MODE === 'e2e' || import.meta.env.MODE === 'test') &&
    shouldStartSlicedOracle(session)
  ) {
    return runWithSlicedOracle(
      'sliced-pane-admission',
      `${admission.type}@${admission.workspace}`,
      () => admitPaneToSession(hostId, session, admission)
    )
  }
  const leafId = admission.type === 'createTerminalTab' ? admission.leafId : admission.newLeafId
  const anchorSlice =
    admission.type === 'createTerminalTab' && admission.sourceAnchor
      ? sourceAnchorSliceIds(admission.sourceAnchor)
      : undefined
  const { loaded, sliced, write } = loadPaneChange(hostId, session, {
    workspace: admission.workspace,
    tabIds: [
      admission.tabId,
      admission.type === 'createTerminalTab' ? admission.afterTabId : undefined,
      ...(anchorSlice?.tabIds ?? [])
    ],
    leafIds:
      admission.type === 'createTerminalTab'
        ? [leafId, ...(anchorSlice?.leafIds ?? [])]
        : [admission.leafId, leafId],
    groupIds:
      admission.type === 'createTerminalTab' && !admission.sourceAnchor
        ? [admission.groupId]
        : undefined
  })
  const workspace = loaded.layout.workspaces[admission.workspace]
  if (workspace && locatePane(workspace, paneKeyOf(admission.tabId, leafId))) {
    return { value: 'exists', session: null }
  }
  let effectiveAdmission: TerminalPaneAdmission = admission
  if (admission.type === 'createTerminalTab' && admission.sourceAnchor) {
    const {
      sourceAnchor,
      groupId: _ignoredGroupId,
      afterTabId: _ignoredAfterTabId,
      ...baseCommand
    } = admission
    const resolved = resolveAnchoredSourceGroup(
      hostId,
      admission.workspace,
      workspace,
      sourceAnchor
    )
    if (!resolved.ok) {
      sourceAnchor.onRefused?.(resolved.reason)
      return { value: 'source_parent_unavailable', session: null }
    }
    effectiveAdmission = {
      ...baseCommand,
      groupId: resolved.groupId,
      afterTabId: resolved.afterTabId
    }
  }
  const held =
    effectiveAdmission.type === 'createTerminalTab'
      ? heldTabAdmission(loaded.layout, effectiveAdmission)
      : null
  if (held) {
    return { value: held, session: null }
  }
  const change = applyPaneMutation(hostId, loaded, sliced, effectiveAdmission, write)
  return { ...change, value: change.value.ok ? 'admitted' : change.value.code }
}

export function withdrawPaneFromSession(
  hostId: WorkspaceSessionPartitionId,
  session: WorkspaceSessionState,
  pane: CommandOf<'closePane'>
): PaneLayoutChange<LayoutRefusalCode | null> {
  if (
    (import.meta.env.MODE === 'e2e' || import.meta.env.MODE === 'test') &&
    shouldStartSlicedOracle(session)
  ) {
    return runWithSlicedOracle('sliced-pane-withdraw', `${pane.type}@${pane.workspace}`, () =>
      withdrawPaneFromSession(hostId, session, pane)
    )
  }
  const { loaded, sliced, write } = loadPaneChange(hostId, session, {
    workspace: pane.workspace,
    tabIds: [pane.tabId],
    leafIds: [pane.leafId]
  })
  const change = applyPaneMutation(hostId, loaded, sliced, pane, write)
  return { ...change, value: change.value.ok ? null : change.value.code }
}

/** Mint IDs in main and rewrite only changed records, preserving unnormalized untouched rows. */
export function applyCommandToSession(
  hostId: WorkspaceSessionPartitionId,
  session: WorkspaceSessionState,
  command: LayoutCommand,
  /** In-memory views absent from saved sessions. */
  views?: PartitionHeldLayout,
  live: LayoutLiveContext = {}
): PaneLayoutChange<LayoutApplyOutcome> {
  if (
    (import.meta.env.MODE === 'e2e' || import.meta.env.MODE === 'test') &&
    shouldStartSlicedOracle(session)
  ) {
    return runWithSlicedOracle('sliced-command-load', `${command.type}@${command.workspace}`, () =>
      applyCommandToSession(hostId, session, command, views, live)
    )
  }
  const context = views
    ? { ...nameBasedLoadContext(), ...heldLayoutLoadContext(views) }
    : nameBasedLoadContext()
  const { loaded, sliced } = loadLayoutCommand(hostId, session, command, context)
  const taken = takenIds(loaded.layout, command)
  if (taken) {
    return { value: taken, session: null }
  }
  let prunedElsewhere = false
  let committedModel: WorkspaceLayoutModel | null = null
  let patchedSession: WorkspaceSessionState | null = null
  const change = applyToSession(loaded, command, views !== undefined, live, (after, model) => {
    const patched = sliced
      ? slicedRecords(session, loaded, after)
      : touchedRecords(session, loaded, after)
    if (!patched) {
      return null
    }
    const pruned = pruneClosedTabTombstonesForCommand(command, patched)
    prunedElsewhere = pruned.pruned
    const next = followRemoteSessionAfterPaneDetach(
      command,
      followRemoteSessionAfterPaneClose(command, session, pruned.session)
    )
    if (sliced && !pruned.pruned && next !== patched) {
      noteSlicedSessionPatch(patched, next, [])
    }
    if (sliced && !pruned.pruned && next === pruned.session) {
      committedModel = model
      patchedSession = patched
    }
    return next
  })
  const withViews =
    sliced && views && change.views
      ? { ...change, views: withSliceViews(views, loaded.layout, change.views) }
      : change
  if (!prunedElsewhere) {
    recordCleanCommittedSlice(
      withViews.session,
      hostId,
      Object.keys(loaded.layout.workspaces),
      committedModel,
      patchedSession
    )
  }
  // Pruned closed-tab records can belong to any workspace.
  return prunedElsewhere ? { ...withViews, workspaces: undefined } : withViews
}

/** Central admission prevents any create path from resurrecting a closed tab. */
function applyToSession(
  loaded: LoadedWorkspaceLayout,
  command: LayoutCommand,
  keepsViews: boolean,
  live: LayoutLiveContext,
  write: (after: WorkspaceSessionState, model: WorkspaceLayoutModel) => WorkspaceSessionState | null
): PaneLayoutChange<LayoutApplyOutcome> {
  const closed = closedIds(loaded.layout, command)
  if (closed) {
    return { value: closed, session: null }
  }
  const applied = applyLayoutCommand(loaded.layout, command, {
    ...live,
    editorDrafts: loaded.desktopView.editorDrafts[command.workspace],
    mintId:
      import.meta.env.MODE === 'e2e' || import.meta.env.MODE === 'test' ? oracleMintId : randomUUID,
    mintLeafId:
      import.meta.env.MODE === 'e2e' || import.meta.env.MODE === 'test'
        ? oracleMintLeafId
        : randomUUID,
    now: import.meta.env.MODE === 'e2e' || import.meta.env.MODE === 'test' ? oracleNow : Date.now,
    droppedLeafReason: 'live-edit'
  })
  // An unchanged model writes, publishes and reloads nothing; its effects (a live start) still run.
  const changed = applied.ok && applied.model !== loaded.layout
  return applied.ok
    ? {
        value: { ok: true, result: applied.result },
        session: changed
          ? write(saveWorkspaceLayout({ ...loaded, layout: applied.model }), applied.model)
          : null,
        effects: applied.effects,
        workspaces: replacedWorkspaces(loaded.layout, applied.model),
        model: applied.model,
        ...(keepsViews && changed ? { views: heldLayoutOfModel(applied.model) } : {})
      }
    : { value: { ok: false, code: applied.code }, session: null }
}
