import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import type { ManagedOrcadPreloadApi } from '../../../../../../preload/api/runtime/managed-orcad-api'
import {
  getOrcadSshDeployment,
  type PublicKnownRuntimeEnvironment
} from '../../../../../../shared/remote-runtime/host-catalog/runtime-environments'
import type { SshTarget } from '../../../../../../shared/remote-runtime/ssh/ssh-types'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '@/components/ui/dialog'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { useTranslate } from '@/i18n/use-translate'
import { useRemoteServerUpdates } from '@/runtime/hosts/updates/use-remote-server-updates'
import { useAppStoreKey } from '@/store/use-app-store-keys'
import {
  assessManagedServerForBatchUpdate,
  summarizeManagedBatchLiveTerminals,
  summarizeManagedBatchOutcome,
  type ManagedServerBatchAssessment
} from './managed-server-batch-update-plan'
import {
  runManagedServerBatchUpdate,
  runSingleManagedBatchItemUpdate
} from './managed-server-batch-update-runner'
import {
  clearManagedServerBatchResults,
  EMPTY_MANAGED_SERVER_RECORD,
  refreshAllManagedServerStatuses,
  useManagedServerStatusStore
} from './managed-server-status-store'
import {
  ManagedBatchLiveTerminalsNotice,
  ManagedBatchProgressBar,
  ManagedBatchStatusLine
} from './ManagedServerBatchUpdateNotices'
import { ManagedServerBatchUpdateRow } from './ManagedServerBatchUpdateRow'

type ManagedServerBatchUpdateDialogProps = {
  open: boolean
  api: Pick<ManagedOrcadPreloadApi, 'getStatus' | 'update'>
  environments: readonly PublicKnownRuntimeEnvironment[]
  sshTargets: readonly SshTarget[]
  onOpenChange: (open: boolean) => void
  onCloseAutoFocus?: (event: Event) => void
  onChanged: () => void
}

function managedServerDisplayName(
  environment: PublicKnownRuntimeEnvironment,
  sshTargets: readonly SshTarget[]
): string {
  const deployment = getOrcadSshDeployment(environment)
  if (!deployment) {
    return environment.name
  }
  return (
    sshTargets.find((target) => target.id === deployment.sshTargetId)?.label ?? environment.name
  )
}

export function ManagedServerBatchUpdateDialog({
  open,
  api,
  environments,
  sshTargets,
  onOpenChange,
  onCloseAutoFocus,
  onChanged
}: ManagedServerBatchUpdateDialogProps): React.JSX.Element {
  const t = useTranslate()
  const records = useManagedServerStatusStore((state) => state.records)
  const batch = useManagedServerStatusStore((state) => state.batch)
  const remoteServerUpdatesRunning = useAppStoreKey('remoteServerUpdatesRunning')
  const remoteUpdateEntries = useRemoteServerUpdates()
  const anyBatchRunning = batch.running || remoteServerUpdatesRunning
  // Per-opening manual overrides: untouched hosts auto-select when their status shows an update.
  const [manualSelection, setManualSelection] = useState<Record<string, boolean>>({})
  const previousOpenRef = useRef(false)

  const environmentIds = useMemo(
    () => environments.map((environment) => environment.id),
    [environments]
  )
  const environmentIdsKey = environmentIds.join('\n')

  const refreshStatuses = useCallback((): void => {
    if (useManagedServerStatusStore.getState().batch.running || remoteServerUpdatesRunning) {
      return
    }
    clearManagedServerBatchResults()
    setManualSelection({})
    void refreshAllManagedServerStatuses(api, environmentIds)
  }, [api, environmentIds, remoteServerUpdatesRunning])

  const handleOpenChange = useCallback(
    (nextOpen: boolean): void => {
      if (!nextOpen) {
        setManualSelection({})
        if (!useManagedServerStatusStore.getState().batch.running) {
          clearManagedServerBatchResults()
        }
      }
      onOpenChange(nextOpen)
    },
    [onOpenChange]
  )

  useEffect(() => {
    const justOpened = open && !previousOpenRef.current
    previousOpenRef.current = open
    if (!justOpened) {
      return
    }
    const currentBatch = useManagedServerStatusStore.getState().batch
    if (!currentBatch.running && currentBatch.targetIds.length === 0) {
      void refreshAllManagedServerStatuses(api, environmentIds)
    }
  }, [open, api, environmentIdsKey, environmentIds])

  const assessments: ManagedServerBatchAssessment[] = useMemo(
    () =>
      environments.map((environment) => {
        const record = records[environment.id] ?? EMPTY_MANAGED_SERVER_RECORD
        return assessManagedServerForBatchUpdate({
          environmentId: environment.id,
          name: managedServerDisplayName(environment, sshTargets),
          status: record.status,
          statusError: record.statusError,
          statusLoading: record.statusLoading
        })
      }),
    [environments, records, sshTargets]
  )

  const selectable = useMemo(
    () =>
      assessments.filter((assessment) => {
        const record = records[assessment.environmentId] ?? EMPTY_MANAGED_SERVER_RECORD
        const remoteRestarting =
          remoteUpdateEntries.get(assessment.environmentId)?.phase === 'restarting'
        return (
          assessment.selectable &&
          !record.statusLoading &&
          record.rowBusy === null &&
          !remoteRestarting
        )
      }),
    [assessments, records, remoteUpdateEntries]
  )

  const selectedIds = useMemo(() => {
    const selected = new Set<string>()
    for (const assessment of selectable) {
      const override = manualSelection[assessment.environmentId]
      const isSelected = override !== undefined ? override : assessment.defaultSelected
      if (isSelected) {
        selected.add(assessment.environmentId)
      }
    }
    return selected
  }, [selectable, manualSelection])

  const anyChecking = assessments.some(
    (assessment) => (records[assessment.environmentId] ?? EMPTY_MANAGED_SERVER_RECORD).statusLoading
  )
  const outdatedCount = assessments.filter(
    (assessment) => assessment.eligibility === 'update-available'
  ).length
  const allCurrent =
    assessments.length > 0 &&
    !anyChecking &&
    !batch.running &&
    assessments.every((assessment) => assessment.eligibility === 'up-to-date')

  const liveTerminals = useMemo(
    () => summarizeManagedBatchLiveTerminals(assessments, selectedIds),
    [assessments, selectedIds]
  )
  const batchSummary = useMemo(
    () => summarizeManagedBatchOutcome(batch.items, batch.targetIds),
    [batch.items, batch.targetIds]
  )

  const selectAllState: boolean | 'indeterminate' =
    selectable.length > 0 && selectedIds.size === selectable.length
      ? true
      : selectedIds.size > 0
        ? 'indeterminate'
        : false

  const toggleAll = (checked: boolean): void => {
    const next: Record<string, boolean> = {}
    for (const assessment of selectable) {
      next[assessment.environmentId] = checked
    }
    setManualSelection(next)
  }

  const selectOutdatedOnly = (): void => {
    const next: Record<string, boolean> = {}
    for (const assessment of selectable) {
      next[assessment.environmentId] = assessment.defaultSelected
    }
    setManualSelection(next)
  }

  const startBatch = (): void => {
    if (anyBatchRunning) {
      return
    }
    const selectedAssessments = assessments.filter((assessment) =>
      selectedIds.has(assessment.environmentId)
    )
    const targets = selectedAssessments.map((assessment) => ({
      environmentId: assessment.environmentId,
      status: assessment.status
    }))
    if (targets.length === 0) {
      return
    }
    // Bind terminal-only pastLiveTerminals consent only to hosts shown with live terminals and no active chats.
    const confirmedLiveTerminalIds = new Set(
      selectedAssessments
        .filter((assessment) => assessment.hasLiveSessions && !assessment.hasActiveChats)
        .map((assessment) => assessment.environmentId)
    )
    setManualSelection({})
    void runManagedServerBatchUpdate({
      api,
      targets,
      confirmedLiveTerminalIds,
      onChanged
    })
  }

  const hasFinishedBatch = !batch.running && batchSummary.total > 0
  const primaryLabel = batch.running
    ? t('auto.components.settings.managedServers.batch.statusUpdating', 'Updating…')
    : selectedIds.size === 0
      ? t('auto.components.settings.managedServers.batch.updateServers', 'Update servers')
      : liveTerminals.serversWithLiveSessions > 0
        ? t(
            'auto.components.settings.managedServers.batch.updateAnywayCount',
            'Update anyway ({{count}})',
            { count: selectedIds.size }
          )
        : t(
            'auto.components.settings.managedServers.batch.updateCount',
            'Update {{count}} servers',
            {
              count: selectedIds.size,
              defaultValue_one: 'Update {{count}} server'
            }
          )

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent
        size="list"
        showCloseButton
        className="flex max-h-[min(720px,calc(100vh-2rem))] flex-col sm:max-w-2xl"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>
            {t('auto.components.settings.managedServers.batch.title', 'Update SSH Orca servers')}
          </DialogTitle>
          <DialogDescription>
            {t(
              'auto.components.settings.managedServers.batch.description',
              'Update Orca on selected SSH hosts from this app, including hosts whose automatic update waited for open terminals.'
            )}
          </DialogDescription>
        </DialogHeader>

        {!batch.running ? <ManagedBatchLiveTerminalsNotice liveTerminals={liveTerminals} /> : null}
        {batch.running ? <ManagedBatchProgressBar summary={batchSummary} /> : null}

        <div className="flex min-h-0 flex-col overflow-hidden rounded-lg border border-border/50 bg-card/30">
          {selectable.length > 0 ? (
            <div className="flex items-center justify-between gap-2 border-b border-border/50 bg-muted/20 px-3 py-2 text-xs text-muted-foreground">
              <label className="flex cursor-pointer items-center gap-2">
                <Checkbox
                  checked={selectAllState}
                  disabled={anyBatchRunning}
                  onCheckedChange={(next) => toggleAll(next === true)}
                  aria-label={t(
                    'auto.components.settings.managedServers.batch.selectAll',
                    'Select all servers'
                  )}
                />
                <span>
                  {t(
                    'auto.components.settings.managedServers.batch.selectedCount',
                    '{{selected}} of {{total}} selected',
                    { selected: selectedIds.size, total: selectable.length }
                  )}
                </span>
              </label>
              {outdatedCount > 0 && outdatedCount < selectable.length ? (
                <Button
                  type="button"
                  variant="link-muted"
                  size="inlineText"
                  disabled={anyBatchRunning}
                  onClick={selectOutdatedOnly}
                >
                  {t(
                    'auto.components.settings.managedServers.batch.selectOutdated',
                    'Select outdated ({{count}})',
                    { count: outdatedCount }
                  )}
                </Button>
              ) : null}
            </div>
          ) : null}

          <div className="scrollbar-sleek min-h-0 divide-y divide-border/50 overflow-y-auto">
            {assessments.map((assessment) => {
              const record = records[assessment.environmentId] ?? EMPTY_MANAGED_SERVER_RECORD
              const batchItem = batch.items[assessment.environmentId]
              const remoteRestarting =
                remoteUpdateEntries.get(assessment.environmentId)?.phase === 'restarting'
              const rowDisabled =
                !assessment.selectable ||
                record.statusLoading ||
                record.rowBusy !== null ||
                remoteRestarting ||
                anyBatchRunning
              return (
                <ManagedServerBatchUpdateRow
                  key={assessment.environmentId}
                  assessment={assessment}
                  batchItem={batchItem}
                  checked={selectedIds.has(assessment.environmentId)}
                  disabled={rowDisabled}
                  batchRunning={anyBatchRunning}
                  onCheckedChange={(checked) =>
                    setManualSelection((current) => ({
                      ...current,
                      [assessment.environmentId]: checked
                    }))
                  }
                  onRetry={() => {
                    void runSingleManagedBatchItemUpdate({
                      api,
                      environmentId: assessment.environmentId,
                      onChanged
                    })
                  }}
                  onForceUpdate={() => {
                    const confirmation = batchItem?.forceableConfirmation
                    if (!confirmation) {
                      return
                    }
                    void runSingleManagedBatchItemUpdate({
                      api,
                      environmentId: assessment.environmentId,
                      pastLiveTerminals: confirmation,
                      onChanged
                    })
                  }}
                />
              )
            })}
          </div>
        </div>

        <ManagedBatchStatusLine
          anyChecking={anyChecking}
          batchRunning={batch.running}
          hasFinishedBatch={hasFinishedBatch}
          allCurrent={allCurrent}
          summary={batchSummary}
        />

        <DialogFooter
          start={
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={anyChecking || anyBatchRunning}
              onClick={refreshStatuses}
            >
              <RefreshCw className={anyChecking ? 'animate-spin' : undefined} />
              {t('auto.components.settings.managedServers.row.refresh', 'Refresh status')}
            </Button>
          }
        >
          <Button type="button" variant="ghost" size="sm" onClick={() => handleOpenChange(false)}>
            {batch.running || hasFinishedBatch
              ? t('auto.components.settings.serverList.close', 'Close')
              : t('auto.components.settings.serverList.cancel', 'Cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            autoFocus={selectedIds.size > 0 && !anyBatchRunning}
            disabled={anyBatchRunning || selectedIds.size === 0}
            onClick={startBatch}
          >
            {batch.running ? <LoadingSpinner className="size-3.5" /> : null}
            {primaryLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
