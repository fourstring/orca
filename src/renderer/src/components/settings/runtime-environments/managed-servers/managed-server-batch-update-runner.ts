import { toast } from 'sonner'
import type { ManagedOrcadPreloadApi } from '../../../../../../preload/api/runtime/managed-orcad-api'
import type {
  OrcadManagedPastLiveTerminals,
  OrcadManagedRuntimeStatus
} from '../../../../../../shared/remote-runtime/orcad-lifecycle/orcad-managed-runtime'
import { translate } from '@/i18n/i18n'
import { readIpcErrorDetail } from '@/runtime/errors/ipc-error'
import { runRemoteServerUpdateBatch } from '@/runtime/hosts/updates/remote-server-update-batch'
import { forceUpdateMessage, managedServerOutcomeLabel } from './managed-server-copy'
import {
  buildManagedBatchUpdateRequest,
  classifyManagedBatchDeployResult,
  summarizeManagedBatchOutcome,
  type ManagedServerBatchItemState
} from './managed-server-batch-update-plan'
import {
  loadManagedServerStatus,
  setManagedServerBatchItem,
  useManagedServerStatusStore
} from './managed-server-status-store'

const MAX_CONCURRENT_MANAGED_SERVER_UPDATES = 2

export type ManagedServerBatchTarget = {
  environmentId: string
  status: OrcadManagedRuntimeStatus | null
}

async function executeOneManagedServerUpdate(args: {
  api: Pick<ManagedOrcadPreloadApi, 'getStatus' | 'update'>
  environmentId: string
  request: { selector: string; pastLiveTerminals?: OrcadManagedPastLiveTerminals }
  incumbentVersion: string | null
}): Promise<void> {
  const { api, environmentId, request, incumbentVersion } = args
  setManagedServerBatchItem(environmentId, {
    phase: 'updating',
    message: null,
    forceableConfirmation: null,
    activeVersion: null
  })
  try {
    const result = await api.update(request)
    const classified = classifyManagedBatchDeployResult(result, incumbentVersion)
    if (classified.phase === 'deferred') {
      const forceableConfirmation =
        request.pastLiveTerminals?.uncounted === true && classified.forceableConfirmation?.uncounted
          ? null
          : classified.forceableConfirmation
      const message = forceableConfirmation
        ? forceUpdateMessage(translate, {
            ...(forceableConfirmation.uncounted ? { uncounted: true as const } : {}),
            ...('liveTerminals' in classified.deferral &&
            classified.deferral.liveTerminals !== undefined
              ? { liveTerminals: classified.deferral.liveTerminals }
              : {})
          })
        : managedServerOutcomeLabel(classified.deferral, translate)
      setManagedServerBatchItem(environmentId, {
        phase: 'deferred',
        message,
        forceableConfirmation,
        activeVersion: null
      })
    } else {
      setManagedServerBatchItem(environmentId, {
        phase: classified.phase,
        message: null,
        forceableConfirmation: null,
        activeVersion: classified.activeVersion
      })
    }
  } catch (error) {
    setManagedServerBatchItem(environmentId, {
      phase: 'failed',
      message:
        readIpcErrorDetail(error) ?? (error instanceof Error ? error.message : String(error)),
      forceableConfirmation: null,
      activeVersion: null
    })
  } finally {
    await loadManagedServerStatus(api, environmentId)
  }
}

function announceBatchCompletion(targetIds: readonly string[]): void {
  const summary = summarizeManagedBatchOutcome(
    useManagedServerStatusStore.getState().batch.items,
    targetIds
  )
  if (summary.total === 0) {
    return
  }
  const issues = summary.deferred + summary.failed
  if (issues === 0) {
    if (summary.updated === 0 && summary.alreadyCurrent > 0) {
      toast.message(
        translate(
          'auto.components.settings.managedServers.batch.toastAllCurrent',
          'Selected servers are already up to date.'
        )
      )
      return
    }
    toast.success(
      translate(
        'auto.components.settings.managedServers.batch.toastUpdated',
        'Updated {{count}} servers.',
        {
          count: summary.updated,
          defaultValue_one: 'Updated {{count}} server.'
        }
      )
    )
    return
  }
  if (summary.updated > 0) {
    toast.message(
      translate(
        'auto.components.settings.managedServers.batch.toastPartial',
        'Updated {{updated}} of {{total}} servers ({{issues}} need attention).',
        {
          updated: summary.updated,
          total: summary.total,
          issues
        }
      )
    )
    return
  }
  toast.error(
    translate(
      'auto.components.settings.managedServers.batch.toastFailed',
      'Could not update {{count}} servers.',
      {
        count: issues,
        defaultValue_one: 'Could not update {{count}} server.'
      }
    )
  )
}

export async function runManagedServerBatchUpdate(args: {
  api: Pick<ManagedOrcadPreloadApi, 'getStatus' | 'update'>
  targets: readonly ManagedServerBatchTarget[]
  /** Host IDs explicitly confirmed as having live terminals at batch confirmation time. */
  confirmedLiveTerminalIds: ReadonlySet<string>
  onChanged: () => void
}): Promise<void> {
  const { api, targets, confirmedLiveTerminalIds, onChanged } = args
  const state = useManagedServerStatusStore.getState()
  if (state.batch.running || targets.length === 0) {
    return
  }
  const runnable = targets.filter(
    (target) => (state.records[target.environmentId]?.rowBusy ?? null) === null
  )
  if (runnable.length === 0) {
    return
  }
  const targetIds = runnable.map((target) => target.environmentId)
  const queuedItems: Record<string, ManagedServerBatchItemState> = {}
  for (const id of targetIds) {
    queuedItems[id] = {
      phase: 'queued',
      message: null,
      forceableConfirmation: null,
      activeVersion: null
    }
  }
  useManagedServerStatusStore.setState({
    batch: {
      running: true,
      targetIds,
      items: queuedItems
    }
  })
  try {
    await runRemoteServerUpdateBatch(
      runnable,
      MAX_CONCURRENT_MANAGED_SERVER_UPDATES,
      async (target) => {
        const request = buildManagedBatchUpdateRequest(
          target.environmentId,
          target.status,
          confirmedLiveTerminalIds
        )
        await executeOneManagedServerUpdate({
          api,
          environmentId: target.environmentId,
          request,
          incumbentVersion: target.status?.activeVersion ?? null
        })
      }
    )
  } finally {
    useManagedServerStatusStore.setState((current) => ({
      batch: { ...current.batch, running: false }
    }))
    onChanged()
    announceBatchCompletion(targetIds)
  }
}

export async function runSingleManagedBatchItemUpdate(args: {
  api: Pick<ManagedOrcadPreloadApi, 'getStatus' | 'update'>
  environmentId: string
  pastLiveTerminals?: OrcadManagedPastLiveTerminals
  onChanged: () => void
}): Promise<void> {
  const { api, environmentId, pastLiveTerminals, onChanged } = args
  const state = useManagedServerStatusStore.getState()
  if (state.batch.running || (state.records[environmentId]?.rowBusy ?? null) !== null) {
    return
  }
  const status = state.records[environmentId]?.status ?? null
  const incumbentVersion = pastLiveTerminals?.incumbentVersion ?? status?.activeVersion ?? null
  const nextTargetIds = state.batch.targetIds.includes(environmentId)
    ? state.batch.targetIds
    : [...state.batch.targetIds, environmentId]
  useManagedServerStatusStore.setState((current) => ({
    batch: {
      running: true,
      targetIds: nextTargetIds,
      items: {
        ...current.batch.items,
        [environmentId]: {
          phase: 'queued',
          message: null,
          forceableConfirmation: null,
          activeVersion: null
        }
      }
    }
  }))
  try {
    await executeOneManagedServerUpdate({
      api,
      environmentId,
      request: pastLiveTerminals
        ? { selector: environmentId, pastLiveTerminals }
        : { selector: environmentId },
      incumbentVersion
    })
  } finally {
    useManagedServerStatusStore.setState((current) => ({
      batch: { ...current.batch, running: false }
    }))
    onChanged()
  }
}
