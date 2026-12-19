import { AlertTriangle, Loader2 } from 'lucide-react'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { Progress } from '@/components/ui/progress'
import { useTranslate } from '@/i18n/use-translate'
import type {
  ManagedBatchLiveTerminalsSummary,
  ManagedBatchOutcomeSummary
} from './managed-server-batch-update-plan'

export function ManagedBatchLiveTerminalsNotice({
  liveTerminals
}: {
  liveTerminals: ManagedBatchLiveTerminalsSummary
}): React.JSX.Element | null {
  const t = useTranslate()
  if (liveTerminals.serversWithLiveSessions === 0) {
    return null
  }
  return (
    <div className="flex gap-2 rounded-lg border border-border bg-muted/40 p-3 text-xs">
      <AlertTriangle className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <p>
        {liveTerminals.totalRunningTerminals > 0
          ? t(
              'auto.components.settings.managedServers.batch.liveTerminalsNotice',
              'Terminals are running on {{servers}} selected servers ({{terminals}} running). They keep running through the update, and their panes reconnect when Orca’s server restarts.',
              {
                servers: liveTerminals.serversWithLiveSessions,
                terminals: liveTerminals.totalRunningTerminals,
                count: liveTerminals.serversWithLiveSessions,
                defaultValue_one:
                  'Terminals are running on {{servers}} selected server ({{terminals}} running). They keep running through the update, and their panes reconnect when Orca’s server restarts.'
              }
            )
          : t(
              'auto.components.settings.managedServers.batch.liveSessionsNotice',
              'Sessions are active on {{servers}} selected servers. They keep running through the update, and their panes reconnect when Orca’s server restarts.',
              {
                servers: liveTerminals.serversWithLiveSessions,
                count: liveTerminals.serversWithLiveSessions,
                defaultValue_one:
                  'Sessions are active on {{servers}} selected server. They keep running through the update, and their panes reconnect when Orca’s server restarts.'
              }
            )}
      </p>
    </div>
  )
}

export function ManagedBatchProgressBar({
  summary
}: {
  summary: ManagedBatchOutcomeSummary
}): React.JSX.Element {
  const t = useTranslate()
  const progressValue =
    summary.total > 0 ? Math.round((summary.completed / summary.total) * 100) : 0
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <LoadingSpinner className="size-3" />
          {t(
            'auto.components.settings.managedServers.batch.progressLabel',
            'Updating servers ({{completed}} of {{total}} complete)…',
            { completed: summary.completed, total: summary.total }
          )}
        </span>
        <span className="tabular-nums">{progressValue}%</span>
      </div>
      <Progress
        value={progressValue}
        aria-label={t(
          'auto.components.settings.managedServers.batch.progressAria',
          'Batch server update progress'
        )}
      />
    </div>
  )
}

export function ManagedBatchStatusLine({
  anyChecking,
  batchRunning,
  hasFinishedBatch,
  allCurrent,
  summary
}: {
  anyChecking: boolean
  batchRunning: boolean
  hasFinishedBatch: boolean
  allCurrent: boolean
  summary: ManagedBatchOutcomeSummary
}): React.JSX.Element | null {
  const t = useTranslate()
  if (anyChecking && !batchRunning) {
    return (
      <div className="inline-flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="size-3.5 animate-spin" />
        {t('auto.components.settings.managedServers.batch.checking', 'Checking SSH servers…')}
      </div>
    )
  }
  if (hasFinishedBatch) {
    return (
      <p className="text-xs text-muted-foreground">
        {t(
          'auto.components.settings.managedServers.batch.summary',
          'Finished: {{updated}} updated, {{current}} up to date, {{deferred}} deferred, {{failed}} failed.',
          {
            updated: summary.updated,
            current: summary.alreadyCurrent,
            deferred: summary.deferred,
            failed: summary.failed
          }
        )}
      </p>
    )
  }
  if (allCurrent) {
    return (
      <p className="text-xs text-muted-foreground">
        {t(
          'auto.components.settings.RemoteServerUpdateDialog.noUpdates',
          'All servers are up to date.'
        )}
      </p>
    )
  }
  return null
}
