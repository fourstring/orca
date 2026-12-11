import { create } from 'zustand'
import type { ManagedOrcadPreloadApi } from '../../../../../../preload/api/runtime/managed-orcad-api'
import type { OrcadManagedRuntimeStatus } from '../../../../../../shared/remote-runtime/orcad-lifecycle/orcad-managed-runtime'
import { readIpcErrorDetail } from '@/runtime/errors/ipc-error'
import type { ManagedServerBatchItemState } from './managed-server-batch-update-plan'
import type { ManagedServerAction } from './use-managed-server-lifecycle'

export type ManagedServerStatusRecord = {
  status: OrcadManagedRuntimeStatus | null
  statusError: string | null
  statusLoading: boolean
  checkedRevision: number
  rowBusy: ManagedServerAction | null
}

export type ManagedServerBatchRun = {
  running: boolean
  targetIds: string[]
  items: Record<string, ManagedServerBatchItemState>
}

export type ManagedServerStatusState = {
  records: Record<string, ManagedServerStatusRecord>
  batch: ManagedServerBatchRun
  statusRevision: number
}

export const EMPTY_MANAGED_SERVER_BATCH: ManagedServerBatchRun = {
  running: false,
  targetIds: [],
  items: {}
}

export const EMPTY_MANAGED_SERVER_RECORD: ManagedServerStatusRecord = {
  status: null,
  statusError: null,
  statusLoading: false,
  checkedRevision: 0,
  rowBusy: null
}

export const useManagedServerStatusStore = create<ManagedServerStatusState>(() => ({
  records: {},
  batch: EMPTY_MANAGED_SERVER_BATCH,
  statusRevision: 0
}))

const inFlightStatusLoads = new Map<string, Promise<void>>()

export function loadManagedServerStatus(
  api: Pick<ManagedOrcadPreloadApi, 'getStatus'>,
  environmentId: string
): Promise<void> {
  const existing = inFlightStatusLoads.get(environmentId)
  if (existing) {
    return existing
  }
  useManagedServerStatusStore.setState((state) => {
    const current = state.records[environmentId] ?? EMPTY_MANAGED_SERVER_RECORD
    return {
      records: {
        ...state.records,
        [environmentId]: { ...current, statusLoading: true }
      }
    }
  })
  const request = api
    .getStatus({ selector: environmentId })
    .then(
      (next) => {
        useManagedServerStatusStore.setState((state) => {
          const current = state.records[environmentId] ?? EMPTY_MANAGED_SERVER_RECORD
          const nextRevision = state.statusRevision + 1
          return {
            statusRevision: nextRevision,
            records: {
              ...state.records,
              [environmentId]: {
                ...current,
                status: next,
                statusError: null,
                statusLoading: false,
                checkedRevision: nextRevision
              }
            }
          }
        })
      },
      (error) => {
        const message =
          readIpcErrorDetail(error) ?? (error instanceof Error ? error.message : String(error))
        useManagedServerStatusStore.setState((state) => {
          const current = state.records[environmentId] ?? EMPTY_MANAGED_SERVER_RECORD
          const nextRevision = state.statusRevision + 1
          return {
            statusRevision: nextRevision,
            records: {
              ...state.records,
              [environmentId]: {
                ...current,
                status: null,
                statusError: message,
                statusLoading: false,
                checkedRevision: nextRevision
              }
            }
          }
        })
      }
    )
    .finally(() => {
      inFlightStatusLoads.delete(environmentId)
    })
  inFlightStatusLoads.set(environmentId, request)
  return request
}

export async function refreshAllManagedServerStatuses(
  api: Pick<ManagedOrcadPreloadApi, 'getStatus'>,
  environmentIds: readonly string[]
): Promise<void> {
  await Promise.allSettled(
    environmentIds.map((environmentId) => loadManagedServerStatus(api, environmentId))
  )
}

export function setManagedServerRowBusy(
  environmentId: string,
  rowBusy: ManagedServerAction | null
): void {
  useManagedServerStatusStore.setState((state) => {
    const current = state.records[environmentId] ?? EMPTY_MANAGED_SERVER_RECORD
    if (current.rowBusy === rowBusy) {
      return state
    }
    return {
      records: {
        ...state.records,
        [environmentId]: { ...current, rowBusy }
      }
    }
  })
}

export function setManagedServerBatchItem(
  environmentId: string,
  item: ManagedServerBatchItemState
): void {
  useManagedServerStatusStore.setState((state) => ({
    batch: {
      ...state.batch,
      items: {
        ...state.batch.items,
        [environmentId]: item
      }
    }
  }))
}

export function clearManagedServerBatchResults(): void {
  useManagedServerStatusStore.setState((state) =>
    state.batch.running ? state : { batch: EMPTY_MANAGED_SERVER_BATCH }
  )
}

export function pruneManagedServerRecords(activeEnvironmentIds: readonly string[]): void {
  const active = new Set(activeEnvironmentIds)
  useManagedServerStatusStore.setState((state) => {
    const nextRecords: Record<string, ManagedServerStatusRecord> = {}
    let changed = false
    for (const [id, record] of Object.entries(state.records)) {
      if (active.has(id)) {
        nextRecords[id] = record
      } else {
        changed = true
      }
    }
    return changed ? { records: nextRecords } : state
  })
}

export function resetManagedServerStatusStoreForTests(): void {
  inFlightStatusLoads.clear()
  useManagedServerStatusStore.setState({
    records: {},
    batch: EMPTY_MANAGED_SERVER_BATCH,
    statusRevision: 0
  })
}
