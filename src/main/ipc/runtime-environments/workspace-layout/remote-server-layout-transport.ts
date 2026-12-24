// Desktop main transport adapter bridging RemoteServerLayoutManager to runtime-environments IPC/connections.

import { z } from 'zod'
import { getPreferredPairedRuntimeConnection } from '../../../../shared/remote-runtime/host-catalog/runtime-environments'
import { classifyRuntimeEnvironmentHost } from '../../../../shared/remote-runtime/host-catalog/runtime-environment-host-kind'
import type { RuntimeHostStatusSnapshot } from '../../../../shared/remote-runtime/host-status/runtime-host-status'
import { resolveEnvironment } from '../../../../shared/remote-runtime/host-store/runtime-environment-store'
import { isRuntimeRelayEndpoint } from '../../../../shared/remote-runtime/pairing/runtime-relay-endpoint'
import { parseRelayedWslHostEnvironmentId } from '../../../../shared/remote-runtime/relay/relayed-wsl-host-id'
import type { RuntimeRpcResponse } from '../../../../shared/remote-runtime/rpc/runtime-rpc-envelope'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import { FLOATING_TERMINAL_WORKTREE_ID } from '../../../../shared/workspace/identity/floating-workspace-id'
import { parseWorkspaceKey } from '../../../../shared/workspace/identity/workspace-scope'
import type { LayoutApplyReply } from '../../../../shared/workspace-layout/workspace-layout-command-types'
import type { RemoteServerLayoutTransport } from '../../../runtime/workspace-layout/remote-server-layout-client'
import type {
  RemoteWorkspaceRowLookupQuery,
  RemoteWorkspaceRowLookupResult
} from '../../../runtime/workspace-layout/remote-server-workspace-lookup'
import { isWslHostIdleStopped } from '../../../wsl/host-lifecycle/wsl-host-idle-stop'
import {
  getRemoteRuntimeSharedControlDiagnostics,
  getRuntimeEnvironmentStatusSnapshot,
  getRuntimeEnvironmentStatusSnapshots,
  sendRemoteRuntimeSharedControlRequestOnRuntime
} from '../connections/runtime-environment-request-connections'
import { getRuntimeEnvironmentTransportGeneration } from '../connections/runtime-environment-transport-generation'
import { isRuntimeEnvironmentManuallyDisconnected } from '../connectivity/runtime-environment-manual-disconnect'
import {
  callRuntimeEnvironment,
  subscribeRuntimeEnvironment
} from '../requests/runtime-environment-transport-routing'
import { onRuntimeEnvironmentStatusPublished } from '../status/runtime-environment-status-owner'

const REMOTE_LAYOUT_TIMEOUT_MS = 15_000
const REMOTE_WORKSPACE_LOOKUP_TIMEOUT_MS = 5_000

const WorktreeShowLookupReplySchema = lazyZodSchema(() =>
  z.object({
    worktree: z.object({
      id: z.string().min(1),
      path: z.string().min(1),
      isArchived: z.boolean(),
      instanceId: z.string().min(1).optional().catch(undefined)
    })
  })
)

function isLayoutApplyReply(value: unknown): value is LayoutApplyReply {
  if (typeof value !== 'object' || value === null) {
    return false
  }
  if (!('ok' in value) || typeof value.ok !== 'boolean') {
    return false
  }
  if (value.ok) {
    return 'result' in value && typeof value.result === 'object' && value.result !== null
  }
  return 'code' in value && typeof value.code === 'string'
}

function matchesVerifiedStatus(
  snapshot: RuntimeHostStatusSnapshot | null,
  pairingRevision: number,
  runtimeId: string
): boolean {
  return Boolean(
    snapshot &&
    !snapshot.retired &&
    snapshot.verification === 'verified' &&
    snapshot.transport === 'ready' &&
    snapshot.pairingRevision === pairingRevision &&
    snapshot.status?.runtimeId === runtimeId
  )
}

function mapLookupErrorCode(code: string): RemoteWorkspaceRowLookupResult {
  if (code === 'selector_not_found' || code === 'selector_ambiguous') {
    return { status: 'not_found' }
  }
  if (
    code === 'runtime_environment_changed' ||
    code === 'runtime_manually_disconnected' ||
    code === 'runtime_environment_asleep' ||
    code === 'runtime_environment_waking'
  ) {
    return { status: 'stale' }
  }
  return code === 'timeout' ? { status: 'timeout' } : { status: 'unavailable' }
}

async function queryRemoteWorkspaceRow(
  userDataPath: string,
  query: RemoteWorkspaceRowLookupQuery
): Promise<RemoteWorkspaceRowLookupResult> {
  const { environmentId, workspaceKey, pairingRevision, runtimeId } = query
  if (query.signal?.aborted) {
    return { status: 'cancelled' }
  }
  if (
    !workspaceKey ||
    workspaceKey.includes('\0') ||
    workspaceKey === FLOATING_TERMINAL_WORKTREE_ID
  ) {
    return { status: 'not_found' }
  }
  if (
    isRuntimeEnvironmentManuallyDisconnected(environmentId) ||
    !matchesVerifiedStatus(
      getRuntimeEnvironmentStatusSnapshot(environmentId),
      pairingRevision,
      runtimeId
    )
  ) {
    return { status: 'stale' }
  }
  const transportGeneration = getRuntimeEnvironmentTransportGeneration(environmentId)
  const timeoutMs = Math.max(1, Math.min(query.timeoutMs, REMOTE_WORKSPACE_LOOKUP_TIMEOUT_MS))
  const timeoutController = new AbortController()
  const timer = setTimeout(() => timeoutController.abort(), timeoutMs)
  timer.unref?.()
  const signal = query.signal
    ? AbortSignal.any([query.signal, timeoutController.signal])
    : timeoutController.signal
  const params = { worktree: `id:${workspaceKey}`, matchFolderWorkspaces: true as const }
  try {
    let response: RuntimeRpcResponse<unknown> | null
    if (parseRelayedWslHostEnvironmentId(environmentId)) {
      response = await callRuntimeEnvironment(
        userDataPath,
        environmentId,
        'worktree.show',
        params,
        timeoutMs,
        pairingRevision,
        undefined,
        { observeOnly: true, background: true, expectedEnvironmentRuntimeId: runtimeId, signal }
      )
    } else {
      const environment = await resolveEnvironment(userDataPath, environmentId)
      if (
        (environment.pairingRevision ?? environment.createdAt) !== pairingRevision ||
        isRuntimeEnvironmentManuallyDisconnected(environment.id)
      ) {
        return { status: 'stale' }
      }
      const connection = getPreferredPairedRuntimeConnection(environment)
      if (getRemoteRuntimeSharedControlDiagnostics(environment.id)?.state === 'ready') {
        response = await sendRemoteRuntimeSharedControlRequestOnRuntime(
          environment.id,
          connection,
          { method: 'worktree.show', params, timeoutMs, signal, idlePassive: true },
          runtimeId
        )
      } else {
        if (
          isRuntimeRelayEndpoint(connection.endpoint) ||
          (classifyRuntimeEnvironmentHost(environment).kind === 'wsl' &&
            isWslHostIdleStopped(environment.id))
        ) {
          return { status: 'stale' }
        }
        response = await callRuntimeEnvironment(
          userDataPath,
          environmentId,
          'worktree.show',
          params,
          timeoutMs,
          pairingRevision,
          undefined,
          { observeOnly: true, background: true, signal }
        )
      }
    }
    if (query.signal?.aborted) {
      return { status: 'cancelled' }
    }
    if (timeoutController.signal.aborted) {
      return { status: 'timeout' }
    }
    if (
      !response ||
      getRuntimeEnvironmentTransportGeneration(environmentId) !== transportGeneration ||
      !matchesVerifiedStatus(
        getRuntimeEnvironmentStatusSnapshot(environmentId),
        pairingRevision,
        runtimeId
      )
    ) {
      return { status: 'stale' }
    }
    if (!response.ok) {
      return mapLookupErrorCode(response.error.code)
    }
    if (response._meta?.runtimeId !== runtimeId) {
      return { status: 'stale' }
    }
    const parsed = WorktreeShowLookupReplySchema.safeParse(response.result)
    if (!parsed.success) {
      return { status: 'unavailable' }
    }
    const wt = parsed.data.worktree
    if (wt.id !== workspaceKey) {
      return { status: 'not_found' }
    }
    if (wt.path.includes('\0')) {
      return { status: 'unavailable' }
    }
    const isFolder = parseWorkspaceKey(workspaceKey)?.type === 'folder'
    return {
      status: 'found',
      row: {
        exists: true,
        workspaceKey: wt.id,
        isArchived: wt.isArchived,
        path: wt.path,
        ...(wt.instanceId ? { instanceId: wt.instanceId } : {}),
        ...(isFolder ? { isFolder: true } : {})
      }
    }
  } catch {
    if (query.signal?.aborted) {
      return { status: 'cancelled' }
    }
    return timeoutController.signal.aborted ? { status: 'timeout' } : { status: 'unavailable' }
  } finally {
    clearTimeout(timer)
  }
}

export function createRemoteServerLayoutTransport(
  getUserDataPath: () => string
): RemoteServerLayoutTransport {
  return {
    getInitialStatuses: () => getRuntimeEnvironmentStatusSnapshots(),
    getStatus: (environmentId) => getRuntimeEnvironmentStatusSnapshot(environmentId),
    onStatusChanged: (listener) => onRuntimeEnvironmentStatusPublished(listener),
    subscribeLayout: async (environmentId, callbacks, signal) => {
      const generation = getRuntimeEnvironmentTransportGeneration(environmentId)
      return subscribeRuntimeEnvironment(
        getUserDataPath(),
        environmentId,
        'layout.subscribe',
        {},
        REMOTE_LAYOUT_TIMEOUT_MS,
        {
          onEvent: (payload) => {
            if (payload.type === 'response') {
              callbacks.onResponse(payload.response)
            } else if (payload.type === 'error') {
              callbacks.onError({ code: payload.code, message: payload.message })
            }
          },
          onClose: callbacks.onClose
        },
        () =>
          !signal.aborted && getRuntimeEnvironmentTransportGeneration(environmentId) === generation,
        signal
      )
    },
    applyLayout: async (environmentId, command, options) => {
      try {
        const response = await callRuntimeEnvironment(
          getUserDataPath(),
          environmentId,
          'layout.apply',
          options?.durable ? { command, durable: true } : { command },
          REMOTE_LAYOUT_TIMEOUT_MS
        )
        if (!response.ok) {
          return null
        }
        return isLayoutApplyReply(response.result) ? response.result : null
      } catch {
        return null
      }
    },
    lookupWorkspaceRow: (query) => queryRemoteWorkspaceRow(getUserDataPath(), query)
  }
}
