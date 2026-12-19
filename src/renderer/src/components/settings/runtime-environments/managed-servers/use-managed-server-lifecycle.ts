import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import {
  orcadUpdateAnywayConfirmation,
  ORCAD_RECOVERY_CHANGED_STATE_CODE,
  type OrcadManagedPastLiveTerminals,
  type OrcadManagedRuntimeStatus
} from '../../../../../../shared/remote-runtime/orcad-lifecycle/orcad-managed-runtime'
import type { PublicKnownRuntimeEnvironment } from '../../../../../../shared/remote-runtime/host-catalog/runtime-environments'
import type { ManagedOrcadPreloadApi } from '../../../../../../preload/api/runtime/managed-orcad-api'
import { useMountedRef } from '@/hooks/useMountedRef'
import { managedServerOutcomeLabel } from './managed-server-copy'
import { readIpcErrorDetail } from '@/runtime/errors/ipc-error'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import {
  EMPTY_MANAGED_SERVER_RECORD,
  loadManagedServerStatus,
  setManagedServerRowBusy,
  useManagedServerStatusStore
} from './managed-server-status-store'

/** Update anyway's consent plus the counted terminals its strip names. */
type HeldUpdate = OrcadManagedPastLiveTerminals & { liveTerminals?: number }

export type ManagedServerAction =
  | 'update'
  | 'forceUpdate'
  | 'rollback'
  | 'recover'
  | 'restoreSnapshot'
  | 'stop'
  | 'cancelStop'
  | 'forget'

export type ManagedServerLifecycle = {
  status: OrcadManagedRuntimeStatus | null
  statusError: string | null
  recovery: OrcadManagedRuntimeStatus['recovery']
  busy: ManagedServerAction | 'status' | null
  batchPhase: 'queued' | 'updating' | null
  confirmingStop: boolean
  confirmingForget: boolean
  confirmingRestore: boolean
  /** An Update deferred only by running or uncounted terminals, which Update anyway restarts past. */
  confirmingForceUpdate: HeldUpdate | null
  setConfirmingForceUpdate: (value: HeldUpdate | null) => void
  setConfirmingStop: (value: boolean) => void
  setConfirmingForget: (value: boolean) => void
  setConfirmingRestore: (value: boolean) => void
  loadStatus: () => Promise<void>
  run: (action: ManagedServerAction) => Promise<void>
}

function outcomeMessage(result: Parameters<typeof managedServerOutcomeLabel>[0]): string | null {
  return result.outcome === 'deferred' ||
    result.outcome === 'refused' ||
    result.outcome === 'failed'
    ? managedServerOutcomeLabel(result)
    : null
}

export function useManagedServerLifecycle({
  api,
  environment,
  onChanged
}: {
  api: ManagedOrcadPreloadApi
  environment: Pick<PublicKnownRuntimeEnvironment, 'id'>
  onChanged: () => void
}): ManagedServerLifecycle {
  const mountedRef = useMountedRef()
  const record = useManagedServerStatusStore(
    (state) => state.records[environment.id] ?? EMPTY_MANAGED_SERVER_RECORD
  )
  const batchItemPhase = useManagedServerStatusStore(
    (state) => state.batch.items[environment.id]?.phase ?? null
  )
  // A dialog update attempt lands in the store; reload once it settles, whether updated, already current or held.
  const dialogAttemptRunning = useAppStoreKey(
    'remoteServerUpdates',
    (entries) => entries.get(environment.id)?.phase === 'restarting'
  )
  const status = record.status
  const statusError = record.statusError
  const batchPhase =
    batchItemPhase === 'queued' || batchItemPhase === 'updating' ? batchItemPhase : null
  const busy: ManagedServerAction | 'status' | null =
    batchPhase !== null || dialogAttemptRunning
      ? 'update'
      : (record.rowBusy ?? (record.statusLoading ? 'status' : null))
  const [confirmingStop, setStopConfirmation] = useState(false)
  const [confirmingForget, setForgetConfirmation] = useState(false)
  const [confirmingRestore, setRestoreConfirmation] = useState(false)
  const [forceUpdateRequest, setForceUpdateRequest] = useState<HeldUpdate | null>(null)
  // Why one choke point: the row shows one confirmation, so opening any closes the rest.
  const openConfirmation = (
    open: 'stop' | 'forget' | 'restore' | 'forceUpdate' | null,
    forceUpdate: HeldUpdate | null = null
  ): void => {
    setStopConfirmation(open === 'stop')
    setForgetConfirmation(open === 'forget')
    setRestoreConfirmation(open === 'restore')
    setForceUpdateRequest(open === 'forceUpdate' ? forceUpdate : null)
  }
  const setConfirmingStop = (value: boolean): void => openConfirmation(value ? 'stop' : null)
  const setConfirmingForget = (value: boolean): void => openConfirmation(value ? 'forget' : null)
  const setConfirmingRestore = (value: boolean): void => openConfirmation(value ? 'restore' : null)
  const setConfirmingForceUpdate = (value: HeldUpdate | null): void =>
    openConfirmation(value ? 'forceUpdate' : null, value)
  // Why derived: another desktop's activation, a stop or a migration voids the confirmation.
  const confirmingForceUpdate =
    forceUpdateRequest &&
    status &&
    status.activeVersion === forceUpdateRequest.incumbentVersion &&
    !status.recovery &&
    !status.migration
      ? forceUpdateRequest
      : null

  const loadStatus = useCallback(async () => {
    await loadManagedServerStatus(api, environment.id)
  }, [api, environment.id])

  const wasDialogAttemptRunning = useRef(dialogAttemptRunning)
  useEffect(() => {
    void loadStatus()
  }, [loadStatus])
  useEffect(() => {
    if (!dialogAttemptRunning && wasDialogAttemptRunning.current) {
      void loadStatus()
    }
    wasDialogAttemptRunning.current = dialogAttemptRunning
  }, [loadStatus, dialogAttemptRunning])

  const run = async (action: ManagedServerAction): Promise<void> => {
    if (batchPhase !== null || dialogAttemptRunning) {
      return
    }
    const pastLiveTerminals = action === 'forceUpdate' ? confirmingForceUpdate : null
    if (action === 'forceUpdate' && !pastLiveTerminals) {
      return
    }
    // The build the operator saw running; Update anyway is refused if the host moved past it.
    const incumbentVersion = status?.activeVersion ?? null
    setManagedServerRowBusy(environment.id, action)
    try {
      const selector = { selector: environment.id }
      const result =
        action === 'update' || action === 'forceUpdate'
          ? await api.update(
              pastLiveTerminals
                ? {
                    ...selector,
                    pastLiveTerminals: {
                      incumbentVersion: pastLiveTerminals.incumbentVersion,
                      ...(pastLiveTerminals.uncounted ? { uncounted: true as const } : {})
                    }
                  }
                : selector
            )
          : action === 'rollback'
            ? await api.rollback(selector)
            : action === 'recover' || action === 'restoreSnapshot'
              ? await api.recover({
                  ...selector,
                  acceptChangedState: action === 'restoreSnapshot'
                })
              : action === 'stop'
                ? await api.stop(selector)
                : action === 'forget'
                  ? await api.forget(selector)
                  : await api.cancelStop(selector)
      const forceable = action === 'update' ? orcadUpdateAnywayConfirmation(result) : null
      const message = forceable ? null : outcomeMessage(result)
      if (mountedRef.current) {
        if (forceable) {
          setConfirmingForceUpdate({
            incumbentVersion,
            ...(forceable === 'uncounted'
              ? { uncounted: true as const }
              : 'liveTerminals' in result && result.liveTerminals !== undefined
                ? { liveTerminals: result.liveTerminals }
                : {})
          })
        } else if (action === 'update' || action === 'forceUpdate') {
          setConfirmingForceUpdate(null)
        }
      }
      if (message) {
        toast.message(message)
      }
      if (
        mountedRef.current &&
        action === 'recover' &&
        result.outcome === 'refused' &&
        'code' in result &&
        result.code === ORCAD_RECOVERY_CHANGED_STATE_CODE
      ) {
        setConfirmingRestore(true)
      }
      onChanged()
    } catch (error) {
      toast.error(readIpcErrorDetail(error) ?? String(error))
    } finally {
      setManagedServerRowBusy(environment.id, null)
      void loadStatus()
    }
  }

  return {
    status,
    statusError,
    recovery: status?.recovery ?? null,
    busy,
    batchPhase,
    confirmingStop,
    confirmingForget,
    confirmingRestore,
    confirmingForceUpdate,
    setConfirmingForceUpdate,
    setConfirmingStop,
    setConfirmingForget,
    setConfirmingRestore,
    loadStatus,
    run
  }
}
