import { useId, useState } from 'react'
import { AlertCircle, CheckCircle2, Download, Loader2, ServerOff } from 'lucide-react'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { migrationPhaseLabel, recoveryLabel, terminalCensusLabel } from './managed-server-copy'
import { managedServerVersionLabel } from './managed-server-row-content'
import type {
  ManagedServerBatchAssessment,
  ManagedServerBatchItemState
} from './managed-server-batch-update-plan'

function batchPhaseBadge(
  item: ManagedServerBatchItemState,
  t: Translate
): { variant: 'outline' | 'destructive' | 'warning'; icon: React.JSX.Element; label: string } {
  switch (item.phase) {
    case 'queued':
      return {
        variant: 'outline',
        icon: <Loader2 className="animate-spin" />,
        label: t('auto.components.settings.RemoteServerUpdateStatus.queued', 'Queued')
      }
    case 'updating':
      return {
        variant: 'outline',
        icon: <Loader2 className="animate-spin" />,
        label: t('auto.components.settings.managedServers.batch.statusUpdating', 'Updating…')
      }
    case 'updated':
      return {
        variant: 'outline',
        icon: <CheckCircle2 className="text-status-success" />,
        label: t('auto.components.settings.RemoteServerUpdateStatus.updated', 'Updated')
      }
    case 'already-current':
      return {
        variant: 'outline',
        icon: <CheckCircle2 className="text-status-success" />,
        label: t('auto.components.settings.RemoteServerUpdateStatus.current', 'Up to date')
      }
    case 'deferred':
      return {
        variant: 'warning',
        icon: <AlertCircle />,
        label: t('auto.components.settings.managedServers.batch.statusDeferred', 'Deferred')
      }
    case 'failed':
      return {
        variant: 'destructive',
        icon: <AlertCircle />,
        label: t('auto.components.settings.RemoteServerUpdateStatus.failed', 'Update failed')
      }
  }
}

function eligibilityBadge(
  assessment: ManagedServerBatchAssessment,
  t: Translate
): { variant: 'outline' | 'destructive' | 'warning'; icon: React.JSX.Element; label: string } {
  switch (assessment.eligibility) {
    case 'checking':
      return {
        variant: 'outline',
        icon: <Loader2 className="animate-spin" />,
        label: t('auto.components.settings.RemoteServerUpdateStatus.checking', 'Checking…')
      }
    case 'update-available':
      return {
        variant: assessment.deferred ? 'warning' : 'outline',
        icon: <Download />,
        label: assessment.deferred
          ? t('auto.components.settings.managedServers.batch.statusDeferred', 'Deferred')
          : t('auto.components.settings.RemoteServerUpdateStatus.available', 'Update available')
      }
    case 'up-to-date':
      return {
        variant: 'outline',
        icon: <CheckCircle2 className="text-status-success" />,
        label: t('auto.components.settings.RemoteServerUpdateStatus.current', 'Up to date')
      }
    case 'unreachable':
      return {
        variant: 'outline',
        icon: <ServerOff />,
        label: t('auto.components.settings.serverList.unreachable', 'Unreachable')
      }
    case 'recovery-required':
      return {
        variant: 'warning',
        icon: <AlertCircle />,
        label: t('auto.components.settings.managedServers.batch.statusRecovery', 'Recovery needed')
      }
    case 'migrating':
      return {
        variant: 'outline',
        icon: <AlertCircle />,
        label: t('auto.components.settings.serverList.movePaused', 'Move paused')
      }
    case 'in-process-terminals':
      return {
        variant: 'warning',
        icon: <AlertCircle />,
        label: t(
          'auto.components.settings.managedServers.batch.statusCloseTerminals',
          'Close terminals first'
        )
      }
    case 'host-newer':
      return {
        variant: 'outline',
        icon: <AlertCircle />,
        label: t(
          'auto.components.settings.managedServers.batch.statusHostNewer',
          'Newer than this app'
        )
      }
    case 'not-running':
      return {
        variant: 'outline',
        icon: <ServerOff />,
        label: t('auto.components.settings.managedServers.row.notRunning', 'Not running')
      }
  }
}

function UnreachableHelp({ details }: { details: string | null }): React.JSX.Element {
  const t = useTranslate()
  const [open, setOpen] = useState(false)
  return (
    <div className="space-y-1.5 text-xs text-muted-foreground">
      <p className="break-words">
        {t(
          'auto.components.settings.RemoteServerUpdateDialog.offlineHelp',
          'Orca couldn’t reach this server.'
        )}
        {details ? (
          <>
            {' '}
            <Button
              type="button"
              variant="link-muted"
              size="inlineText"
              aria-expanded={open}
              onClick={() => setOpen((value) => !value)}
            >
              {open
                ? t('auto.components.settings.RemoteServerUpdateDialog.hideDetails', 'Hide details')
                : t(
                    'auto.components.settings.RemoteServerUpdateDialog.showDetails',
                    'Show details'
                  )}
            </Button>
          </>
        ) : null}
      </p>
      {details && open ? (
        <pre className="max-h-28 overflow-y-auto whitespace-pre-wrap break-words rounded bg-muted px-2 py-1.5 font-mono text-2xs scrollbar-sleek">
          {details}
        </pre>
      ) : null}
    </div>
  )
}

function assessmentHelpText(assessment: ManagedServerBatchAssessment, t: Translate): string | null {
  if (assessment.eligibility === 'recovery-required' && assessment.status?.recovery) {
    return recoveryLabel(assessment.status.recovery, t)
  }
  if (assessment.eligibility === 'migrating' && assessment.status?.migration) {
    return t('auto.components.settings.managedServers.row.migration', 'Migration: {{phase}}', {
      phase: migrationPhaseLabel(assessment.status.migration.phase, t)
    })
  }
  if (assessment.eligibility === 'in-process-terminals') {
    return t(
      'auto.components.settings.managedServers.batch.inProcessHelp',
      '{{count}} terminals run inside Orca’s server process and cannot survive a restart. Close them before updating.',
      {
        count: assessment.inProcessSessions,
        defaultValue_one:
          '{{count}} terminal runs inside Orca’s server process and cannot survive a restart. Close it before updating.'
      }
    )
  }
  if (assessment.eligibility === 'host-newer') {
    return t(
      'auto.components.settings.managedServers.outcome.hostNewer',
      'Not done: a newer Orca last ran this host’s server. Update Orca, then try again.'
    )
  }
  if (assessment.eligibility === 'update-available' && assessment.uncountedTerminals) {
    return t(
      'auto.components.settings.managedServers.batch.uncountedHint',
      'Orca couldn’t count running terminals on this host, so it won’t force past them automatically.'
    )
  }
  return null
}

type ManagedServerBatchUpdateRowProps = {
  assessment: ManagedServerBatchAssessment
  batchItem: ManagedServerBatchItemState | undefined
  checked: boolean
  disabled: boolean
  batchRunning: boolean
  onCheckedChange: (checked: boolean) => void
  onRetry: () => void
  onForceUpdate: () => void
}

export function ManagedServerBatchUpdateRow({
  assessment,
  batchItem,
  checked,
  disabled,
  batchRunning,
  onCheckedChange,
  onRetry,
  onForceUpdate
}: ManagedServerBatchUpdateRowProps): React.JSX.Element {
  const t = useTranslate()
  const checkboxId = useId()
  const badge = batchItem ? batchPhaseBadge(batchItem, t) : eligibilityBadge(assessment, t)
  const versionText = managedServerVersionLabel(assessment.status, assessment.statusError, t)
  const terminalText = assessment.status
    ? terminalCensusLabel(assessment.status.terminals, t)
    : null
  const subtitleParts = [
    assessment.status && assessment.activeVersion !== null
      ? t('auto.components.settings.serverList.version', 'v{{version}}', { version: versionText })
      : versionText,
    terminalText
  ].filter(Boolean)
  const helpText = batchItem?.message ?? assessmentHelpText(assessment, t)
  const isError = batchItem?.phase === 'failed'
  const showForceAction =
    !batchRunning && batchItem?.phase === 'deferred' && batchItem.forceableConfirmation !== null
  const showRetryAction = !batchRunning && batchItem?.phase === 'failed'

  return (
    <div className="space-y-2 px-3 py-3">
      <div className="flex items-start gap-3">
        <Checkbox
          id={checkboxId}
          checked={checked}
          disabled={disabled}
          onCheckedChange={(next) => onCheckedChange(next === true)}
          aria-label={assessment.name}
          className="mt-0.5"
        />
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <label
              htmlFor={checkboxId}
              className={
                disabled
                  ? 'truncate text-sm font-medium text-muted-foreground'
                  : 'cursor-pointer truncate text-sm font-medium'
              }
            >
              {assessment.name}
            </label>
            <Badge variant={badge.variant}>
              {badge.icon}
              {badge.label}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{subtitleParts.join(' · ')}</p>
        </div>
        {showForceAction ? (
          <Button type="button" variant="outline" size="xs" onClick={onForceUpdate}>
            {t('auto.components.settings.managedServers.row.updateAnyway', 'Update anyway')}
          </Button>
        ) : showRetryAction ? (
          <Button type="button" variant="outline" size="xs" onClick={onRetry}>
            {t('auto.components.settings.RemoteServerUpdateDialog.retry', 'Retry')}
          </Button>
        ) : null}
      </div>
      {assessment.eligibility === 'unreachable' && !batchItem ? (
        <div className="pl-7">
          <UnreachableHelp details={assessment.statusError} />
        </div>
      ) : helpText ? (
        <p
          className={
            isError
              ? 'pl-7 text-xs break-words text-destructive'
              : 'pl-7 text-xs break-words text-muted-foreground'
          }
        >
          {helpText}
        </p>
      ) : null}
    </div>
  )
}
