import { toast } from 'sonner'
import { translate } from '@/i18n/i18n'
import { useAppStore } from '@/store/index'
import type { AppState } from '@/store/types'
import { getIndexedRepoMap } from '@/store/repos/repository-catalog-index'
import { getAgentCatalog } from '@/lib/agent-catalog/agent-catalog'
import { teammateViewOperationRoute } from '@/lib/workspace/ownership/fixed-workspace-operation-route'
import * as folderOwner from '@/lib/workspace/ownership/folder-workspace-runtime-owner'
import * as busClient from '@/window-bus/window-bus-client'
import { useWindowTopologyStore } from '@/window-bus/window-topology-store'
import { formatAgentTypeLabel } from '../../../../../shared/agent-status/presentation/agent-type-label'
import type { TuiAgent } from '../../../../../shared/agent-launch/catalog/tui-agent'
import * as execHost from '../../../../../shared/execution-host/execution-host'
import type * as dirTypes from '../../../../../shared/multi-window/global-agent-directory-types'
import * as proto from '../../../../../shared/multi-window/window-bus-protocol'
import type { OrcaWindowId } from '../../../../../shared/multi-window/window-descriptor-types'
import { parseWorkspaceKey } from '../../../../../shared/workspace/identity/workspace-scope'
import { isWorktreeRetiredByRemoval } from '../../../../../shared/worktree/removal/removal-visibility'

export {
  AGENT_SELECTION_DELIVER_METHOD,
  AGENT_SELECTION_LAUNCH_METHOD,
  AGENT_SELECTION_RPC_NAMESPACE
} from '../../../../../shared/multi-window/window-bus-protocol'

export type CrossWindowAgentSelectionDeliverer = {
  deliverToTarget: (
    request: dirTypes.DeliverAgentSelectionRequest
  ) => Promise<dirTypes.DeliverAgentSelectionResult>
  launchNewAgent: (
    request: dirTypes.LaunchAgentWithSelectionRequest
  ) => Promise<dirTypes.LaunchAgentWithSelectionResult>
}

export type LaunchableWorkspaceLookupState = Pick<
  AppState,
  'getKnownWorktreeById' | 'repos' | 'folderWorkspaces' | 'projectGroups'
> &
  Partial<Pick<AppState, 'activeWorktreeId' | 'activeWorkspaceExecutionHostId'>>

export type LaunchableWorkspaceTarget = {
  readonly kind: 'folder' | 'worktree'
  readonly worktreeId: string
  readonly executionHostId: execHost.ExecutionHostId | null
}

let customDeliverer: CrossWindowAgentSelectionDeliverer | null = null

export function registerCrossWindowAgentSelectionDeliverer(
  deliverer: CrossWindowAgentSelectionDeliverer | null
): () => void {
  customDeliverer = deliverer
  return () => {
    if (customDeliverer === deliverer) {
      customDeliverer = null
    }
  }
}

export function isAuxiliaryWorkbenchWindow(): boolean {
  return (
    typeof window !== 'undefined' && window.api?.windows?.bootstrap?.role === 'auxiliary-workbench'
  )
}

const currentWindowId = (): OrcaWindowId | undefined =>
  typeof window !== 'undefined' ? window.api?.windows?.bootstrap?.windowId : undefined

const resolvePrimaryWindowId = (): OrcaWindowId =>
  Object.values(useWindowTopologyStore.getState().windowsById).find(
    (entry) => entry?.role === 'primary'
  )?.windowId ?? 'win_primary'

const toAgentSelectionErrorCode = (error: unknown): dirTypes.AgentSelectionDeliveryErrorCode =>
  busClient.isWindowBusError(error) &&
  (error.code === 'AGENT_INPUT_BLOCKED' || error.code === 'AGENT_TARGET_NOT_FOUND')
    ? error.code
    : 'HANDLER_ERROR'

export function resolveLaunchableWorkspaceTarget(
  state: LaunchableWorkspaceLookupState,
  worktreeId: string | null | undefined,
  requestedExecutionHostId?: string | null
): LaunchableWorkspaceTarget | null {
  if (
    !worktreeId ||
    worktreeId.startsWith('github-pr:') ||
    teammateViewOperationRoute(worktreeId) !== null
  ) {
    return null
  }
  const rawHost = requestedExecutionHostId?.trim() || null
  const parsedHost = rawHost ? execHost.parseExecutionHostId(rawHost) : null
  if (rawHost && !parsedHost) {
    return null
  }
  const scope = parseWorkspaceKey(worktreeId)
  const wt = state.getKnownWorktreeById(worktreeId, parsedHost?.id)
  if (wt && isWorktreeRetiredByRemoval(wt)) {
    return null
  }
  if (scope?.type === 'folder') {
    const owner = folderOwner.findFolderWorkspaceOwner(
      state,
      scope.folderWorkspaceId,
      parsedHost?.id
    )
    if (!wt && !owner) {
      return null
    }
    return {
      kind: 'folder',
      worktreeId,
      executionHostId:
        parsedHost?.id ??
        folderOwner.getExecutionHostIdForFolderWorkspace(state, scope.folderWorkspaceId)
    }
  }
  if (!wt) {
    return null
  }
  const rowHost =
    'hostId' in wt && typeof wt.hostId === 'string' && wt.hostId
      ? (execHost.parseExecutionHostId(wt.hostId)?.id ?? null)
      : null
  const repo = rowHost ? null : getIndexedRepoMap(state.repos).get(wt.repoId)
  return {
    kind: 'worktree',
    worktreeId,
    executionHostId:
      parsedHost?.id ?? rowHost ?? (repo ? execHost.getRepoExecutionHostId(repo) : null)
  }
}

export function isLaunchableWorkspaceId(
  worktreeId: string | null | undefined
): worktreeId is string {
  return resolveLaunchableWorkspaceTarget(useAppStore.getState(), worktreeId) !== null
}

export function resolveSourceExecutionHostId(worktreeId: string | null | undefined): string | null {
  return (
    resolveLaunchableWorkspaceTarget(useAppStore.getState(), worktreeId)?.executionHostId ?? null
  )
}

export function resolveDefaultLaunchAgentId(): TuiAgent {
  const configured = useAppStore.getState().settings?.defaultTuiAgent
  return configured && configured !== 'blank' ? configured : (getAgentCatalog()[0]?.id ?? 'claude')
}

function reportDeliveryToast(
  result: { ok: true } | { ok: false; reason: string },
  mode: dirTypes.CrossWindowSelectionDeliveryMode,
  label: string
): void {
  if (!result.ok) {
    toast.error(
      translate('auto.store.slices.ui.53883b7bc3', "Couldn't send to {{value0}}", {
        value0: label
      }),
      { description: result.reason }
    )
  } else if (mode === 'send') {
    toast.success(
      translate('auto.store.slices.ui.66e3bd7ce6', 'Sent to {{value0}}', { value0: label })
    )
  }
}

export async function deliverEditorSelectionToTarget(args: {
  target: dirTypes.GlobalAgentTargetRecord
  mode: dirTypes.CrossWindowSelectionDeliveryMode
  selection: dirTypes.FormattedEditorSelectionPayload
}): Promise<dirTypes.DeliverAgentSelectionResult> {
  const { target, mode, selection } = args
  const sourceWindowId = currentWindowId()
  const request: dirTypes.DeliverAgentSelectionRequest = {
    targetKey: target.targetKey,
    mode,
    selection,
    ...(sourceWindowId ? { sourceWindowId } : {})
  }
  const needsCrossWindow =
    isAuxiliaryWorkbenchWindow() ||
    (sourceWindowId !== undefined && target.hostWindowId !== sourceWindowId)

  let result: dirTypes.DeliverAgentSelectionResult
  try {
    if (customDeliverer) {
      result = await customDeliverer.deliverToTarget(request)
    } else if (needsCrossWindow) {
      result = await busClient.callWindowRpc<dirTypes.DeliverAgentSelectionResult>(
        { kind: 'unicast', windowId: target.hostWindowId },
        proto.AGENT_SELECTION_RPC_NAMESPACE,
        proto.AGENT_SELECTION_DELIVER_METHOD,
        [request]
      )
    } else {
      const { deliverCrossWindowAgentSelection } =
        await import('@/window-bus/deliver-cross-window-agent-selection')
      result = await deliverCrossWindowAgentSelection(request)
    }
  } catch (error) {
    result = {
      ok: false,
      errorCode: toAgentSelectionErrorCode(error),
      reason: error instanceof Error ? error.message : 'Failed to deliver selection',
      targetKey: target.targetKey
    }
  }

  reportDeliveryToast(
    result,
    mode,
    target.displayTitle.trim() || formatAgentTypeLabel(target.agentId)
  )
  return result
}

export async function launchNewAgentWithEditorSelection(args: {
  worktreeId: string
  executionHostId: string | null
  mode: dirTypes.CrossWindowSelectionDeliveryMode
  selection: dirTypes.FormattedEditorSelectionPayload
  agentId?: string
}): Promise<dirTypes.LaunchAgentWithSelectionResult> {
  const sourceWindowId = currentWindowId()
  const agentId = args.agentId ?? resolveDefaultLaunchAgentId()
  const request: dirTypes.LaunchAgentWithSelectionRequest = {
    worktreeId: args.worktreeId,
    executionHostId: args.executionHostId,
    agentId,
    mode: args.mode,
    selection: args.selection,
    ...(sourceWindowId ? { sourceWindowId } : {})
  }

  let result: dirTypes.LaunchAgentWithSelectionResult
  try {
    if (customDeliverer) {
      result = await customDeliverer.launchNewAgent(request)
    } else if (isAuxiliaryWorkbenchWindow()) {
      result = await busClient.callWindowRpc<dirTypes.LaunchAgentWithSelectionResult>(
        { kind: 'unicast', windowId: resolvePrimaryWindowId() },
        proto.AGENT_SELECTION_RPC_NAMESPACE,
        proto.AGENT_SELECTION_LAUNCH_METHOD,
        [request]
      )
    } else {
      const { launchCrossWindowAgentWithSelection } =
        await import('@/window-bus/launch-cross-window-agent-with-selection')
      result = await launchCrossWindowAgentWithSelection(request)
    }
  } catch (error) {
    result = {
      ok: false,
      errorCode: toAgentSelectionErrorCode(error),
      reason: error instanceof Error ? error.message : 'Failed to start agent'
    }
  }

  reportDeliveryToast(result, args.mode, formatAgentTypeLabel(agentId))
  return result
}
