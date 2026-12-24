// Pre-check verified worker source anchor for initial pane sizing before PTY spawn; commit-time admission still re-verifies.

import { inCallerTabGroup } from './caller-pane-placement'
import { heldTerminalCreate } from '../../session-tabs/person/teammate-workspace-surfaces'
import type { TerminalCreateOptions } from './terminal-create-options'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { paneSessionPartition } from '../../../../shared/workspace-session/teammate-homes-session-partition'
import type { WorkspaceSessionState } from '../../../../shared/workspace-session/workspace-session-state-types'
import { loadPaneCommandLayout } from '../../../persistence/terminal-topology/pane-admission/pane-admission-slice-load'
import {
  resolveAnchoredSourceGroup,
  sourceAnchorSliceIds,
  type VerifiedSourceGroupAnchor
} from '../../../persistence/terminal-topology/pane-admission/source-group-anchor'
import { OrchestrationError } from '../../orchestration/orchestration-error'

export function preflightAnchoredTerminalGroupId(args: {
  list: string
  connectionId: string | null
  saved: WorkspaceSessionState | null
  sourceAnchor: VerifiedSourceGroupAnchor
}): string {
  const partition = paneSessionPartition(args.list, args.connectionId) ?? LOCAL_EXECUTION_HOST_ID
  const sliceIds = sourceAnchorSliceIds(args.sourceAnchor)
  const preloadedWorkspace = args.saved
    ? loadPaneCommandLayout(partition, args.saved, {
        workspace: args.list,
        tabIds: sliceIds.tabIds,
        leafIds: sliceIds.leafIds
      }).loaded.layout.workspaces[args.list]
    : undefined
  const anchored = resolveAnchoredSourceGroup(
    partition,
    args.list,
    preloadedWorkspace,
    args.sourceAnchor
  )
  if (!anchored.ok) {
    throw new OrchestrationError(
      'worker_parent_tab_missing',
      `The parent tab for this worker is no longer available (${anchored.reason}). No worker was started.`,
      { effectsApplied: false, reason: anchored.reason }
    )
  }
  return anchored.groupId
}

export function prepareTerminalCreatePlacement(args: {
  list: string
  connectionId: string | null
  saved: WorkspaceSessionState | null
  agentOpts: TerminalCreateOptions
  opts: Pick<TerminalCreateOptions, 'tabId' | 'leafId' | 'initialSize'>
  fallbackGroupId: string | undefined
}): {
  launchOpts: TerminalCreateOptions
  initialSizeArgs: {
    workspaceId: string
    tabId: string | undefined
    leafId: string | undefined
    groupId: string | undefined
    initialSize: TerminalCreateOptions['initialSize']
  }
} {
  const heldOpts = heldTerminalCreate({ id: args.list }, args.agentOpts)
  if (heldOpts.sourceAnchor) {
    const launchOpts: TerminalCreateOptions = {
      ...heldOpts,
      targetGroupId: undefined,
      afterTabId: undefined
    }
    const groupId = preflightAnchoredTerminalGroupId({
      list: args.list,
      connectionId: args.connectionId,
      saved: args.saved,
      sourceAnchor: heldOpts.sourceAnchor
    })
    return {
      launchOpts,
      initialSizeArgs: {
        workspaceId: args.list,
        tabId: args.opts.tabId,
        leafId: args.opts.leafId,
        groupId,
        initialSize: args.opts.initialSize
      }
    }
  }
  const launchOpts = inCallerTabGroup(args.saved, args.list, heldOpts)
  const groupId =
    launchOpts.targetGroupId ??
    args.fallbackGroupId ??
    args.saved?.activeGroupIdByWorktree?.[args.list]
  return {
    launchOpts,
    initialSizeArgs: {
      workspaceId: args.list,
      tabId: args.opts.tabId,
      leafId: args.opts.leafId,
      groupId,
      initialSize: args.opts.initialSize
    }
  }
}
