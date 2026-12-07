import React from 'react'
import { Code2, Folder, RotateCw, ShieldAlert, ShieldCheck, Wrench } from 'lucide-react'
import { SelectedTextCopyMenu } from '@/components/clipboard/SelectedTextCopyMenu'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { LoadingSpinner } from '@/components/ui/LoadingSpinner'
import { Progress } from '@/components/ui/progress'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { cn } from '@/lib/class-names'
import { keepFocusPressProps } from '@/lib/overlay-interaction/focus-keeping-press'
import type { LspSessionStatusSnapshot } from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import {
  formatLifecycleLabel,
  formatProgressSummary,
  formatProjectRootBasename,
  formatTrustLabel,
  getEffectiveSessionState,
  type LspEffectiveLifecycleState
} from './lsp-status-presentation'

function SessionLifecycleBadge({
  state,
  t
}: {
  state: LspEffectiveLifecycleState
  t: Translate
}): React.JSX.Element {
  const label = formatLifecycleLabel(state, t)
  switch (state) {
    case 'starting':
    case 'indexing':
      return (
        <Badge variant="secondary">
          <LoadingSpinner className="size-2.5" />
          <span>{label}</span>
        </Badge>
      )
    case 'ready':
      return (
        <Badge variant="dot">
          <span className="size-1.5 shrink-0 rounded-full bg-status-success" aria-hidden="true" />
          <span>{label}</span>
        </Badge>
      )
    case 'degraded':
      return <Badge variant="warning">{label}</Badge>
    case 'error':
      return <Badge variant="destructive">{label}</Badge>
  }
}

export function EditorLspStatusPopoverContent({
  sessions,
  restartingKeys,
  visiblePendingKeys,
  isBulkRestartDisabled,
  isBulkRestartPendingVisible,
  restartError,
  onRestartSession,
  onRestartAll
}: {
  sessions: readonly LspSessionStatusSnapshot[]
  restartingKeys: ReadonlySet<string>
  visiblePendingKeys: ReadonlySet<string>
  isBulkRestartDisabled: boolean
  isBulkRestartPendingVisible: boolean
  restartError: string | null
  onRestartSession: (session: LspSessionStatusSnapshot) => void
  onRestartAll: () => void
}): React.JSX.Element {
  const t = useTranslate()
  const isMultiServer = sessions.length > 1

  return (
    <SelectedTextCopyMenu>
      <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
        <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
          <Code2 className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="truncate">
            {isMultiServer
              ? t('editor.lspStatus.popoverTitlePlural', 'Language Servers')
              : t('editor.lspStatus.popoverTitle', 'Language Server')}
          </span>
        </div>
        <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
          {t('editor.lspStatus.activeCount', '{{count}} active', { count: sessions.length })}
        </span>
      </div>

      <div className="scrollbar-sleek max-h-[22rem] divide-y divide-border overflow-y-auto">
        {sessions.map((session) => {
          const effectiveState = getEffectiveSessionState(session)
          const displayName = session.displayName.trim() || session.serverId
          const showServerId =
            Boolean(session.serverId) &&
            session.serverId.toLowerCase() !== displayName.toLowerCase()
          const progressInfo =
            session.progress && session.progress.kind !== 'end'
              ? formatProgressSummary(session.progress, t)
              : null
          const isRowDisabled = isBulkRestartDisabled || restartingKeys.has(session.sessionKey)
          const isRowPendingVisible =
            isBulkRestartPendingVisible || visiblePendingKeys.has(session.sessionKey)
          const hasToolchain = Boolean(
            session.activeToolchainLabel?.trim() || session.activeToolchainPath?.trim()
          )
          const showErrorBox =
            (effectiveState === 'error' || effectiveState === 'degraded') &&
            Boolean(session.errorMessage?.trim())

          return (
            <div
              key={session.sessionKey}
              data-lsp-session-key={session.sessionKey}
              className="space-y-2 px-3 py-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-baseline gap-1.5">
                  <span className="truncate text-xs font-medium text-foreground">
                    {displayName}
                  </span>
                  {showServerId ? (
                    <span className="truncate font-mono text-2xs text-muted-foreground">
                      {session.serverId}
                    </span>
                  ) : null}
                </div>
                <SessionLifecycleBadge state={effectiveState} t={t} />
              </div>

              <div className="flex items-center justify-between gap-2 text-2xs">
                <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
                  <span
                    className="inline-flex min-w-0 items-center gap-1"
                    title={session.projectRoot}
                  >
                    <Folder className="size-3 shrink-0" aria-hidden="true" />
                    <span className="truncate font-mono">
                      {formatProjectRootBasename(session.projectRoot)}
                    </span>
                  </span>
                  <span
                    className={cn(
                      'inline-flex shrink-0 items-center gap-1',
                      session.trustedWorkspace
                        ? 'text-muted-foreground'
                        : 'text-status-warning-text'
                    )}
                  >
                    {session.trustedWorkspace ? (
                      <ShieldCheck
                        className="size-3 shrink-0 text-status-success"
                        aria-hidden="true"
                      />
                    ) : (
                      <ShieldAlert className="size-3 shrink-0" aria-hidden="true" />
                    )}
                    <span>{formatTrustLabel(session.trustedWorkspace, t)}</span>
                  </span>
                </div>
                {isMultiServer ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={isRowDisabled}
                    data-lsp-restart-session={session.sessionKey}
                    {...keepFocusPressProps}
                    className="w-24 shrink-0 justify-center"
                    onClick={() => onRestartSession(session)}
                    aria-label={t('editor.lspStatus.restartServerAria', 'Restart {{server}}', {
                      server: displayName
                    })}
                  >
                    {isRowPendingVisible ? (
                      <>
                        <LoadingSpinner className="size-3" />
                        <span>{t('editor.lspStatus.restartingShort', 'Restarting…')}</span>
                      </>
                    ) : (
                      <>
                        <RotateCw className="size-3" aria-hidden="true" />
                        <span>{t('editor.lspStatus.restartShort', 'Restart')}</span>
                      </>
                    )}
                  </Button>
                ) : null}
              </div>

              {hasToolchain ? (
                <div className="flex items-start gap-1.5 text-2xs text-muted-foreground">
                  <Wrench className="mt-0.5 size-3 shrink-0" aria-hidden="true" />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    {session.activeToolchainLabel?.trim() ? (
                      <div className="truncate font-medium text-foreground/85">
                        {session.activeToolchainLabel}
                      </div>
                    ) : null}
                    {session.activeToolchainPath?.trim() ? (
                      <div
                        className="break-all font-mono text-2xs text-muted-foreground"
                        title={session.activeToolchainPath}
                      >
                        {session.activeToolchainPath}
                      </div>
                    ) : null}
                  </div>
                </div>
              ) : null}

              {progressInfo ? (
                <div className="space-y-1.5 rounded-md border border-border bg-secondary/40 px-2.5 py-2">
                  <div className="flex items-center justify-between gap-2 text-2xs">
                    <span className="truncate font-medium text-foreground">
                      {progressInfo.title}
                    </span>
                    {progressInfo.percentage !== null ? (
                      <span className="shrink-0 font-mono tabular-nums text-muted-foreground">
                        {progressInfo.percentage}%
                      </span>
                    ) : null}
                  </div>
                  {progressInfo.message ? (
                    <div className="truncate text-2xs text-muted-foreground">
                      {progressInfo.message}
                    </div>
                  ) : null}
                  {progressInfo.percentage !== null ? (
                    <Progress value={progressInfo.percentage} className="h-1.5" />
                  ) : null}
                </div>
              ) : null}

              {showErrorBox ? (
                <div
                  role="alert"
                  className={cn(
                    'rounded-md border px-2.5 py-1.5 text-2xs leading-relaxed break-words',
                    effectiveState === 'error'
                      ? 'border-destructive/30 bg-destructive/10 text-destructive'
                      : 'border-status-warning-border bg-status-warning-background text-status-warning-text'
                  )}
                >
                  {session.errorMessage}
                </div>
              ) : null}
            </div>
          )
        })}
      </div>

      {restartError ? (
        <div
          role="alert"
          className="border-t border-destructive/30 bg-destructive/10 px-3 py-1.5 text-2xs text-destructive"
        >
          {restartError}
        </div>
      ) : null}

      <div className="border-t border-border px-3 py-2">
        <Button
          type="button"
          variant="outline"
          size="xs"
          disabled={isBulkRestartDisabled}
          data-lsp-restart-all=""
          {...keepFocusPressProps}
          className="w-full justify-center"
          onClick={onRestartAll}
        >
          {isBulkRestartPendingVisible ? (
            <>
              <LoadingSpinner className="size-3" />
              <span>{t('editor.lspStatus.restarting', 'Restarting…')}</span>
            </>
          ) : (
            <>
              <RotateCw className="size-3" aria-hidden="true" />
              <span>
                {isMultiServer
                  ? t('editor.lspStatus.restartAllServers', 'Restart All Language Servers')
                  : t('editor.lspStatus.restartServer', 'Restart Language Server')}
              </span>
            </>
          )}
        </Button>
      </div>
    </SelectedTextCopyMenu>
  )
}
