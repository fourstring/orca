import type { Translate } from '@/i18n/use-translate'
import type {
  LspSessionStatusSnapshot,
  LspWorkDoneProgressPayload
} from '../../../../../shared/rpc-contract/lsp/lsp-rpc-contract'

export type LspEffectiveLifecycleState = 'starting' | 'indexing' | 'ready' | 'degraded' | 'error'

const STATE_PRIORITY: Record<LspEffectiveLifecycleState, number> = {
  error: 5,
  degraded: 4,
  indexing: 3,
  starting: 2,
  ready: 1
}

export function getEffectiveSessionState(
  session: LspSessionStatusSnapshot
): LspEffectiveLifecycleState {
  if (session.state === 'error') {
    return 'error'
  }
  if (session.state === 'degraded') {
    return 'degraded'
  }
  if (session.state === 'indexing' || (session.progress && session.progress.kind !== 'end')) {
    return 'indexing'
  }
  if (session.state === 'starting') {
    return 'starting'
  }
  return 'ready'
}

export function clampProgressPercentage(percentage: number | undefined): number | null {
  if (typeof percentage !== 'number' || !Number.isFinite(percentage)) {
    return null
  }
  return Math.round(Math.max(0, Math.min(100, percentage)))
}

export function formatProjectRootBasename(projectRoot: string): string {
  const trimmed = projectRoot.replace(/[\\/]+$/, '')
  if (!trimmed) {
    return projectRoot
  }
  const lastSep = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (lastSep === -1) {
    return trimmed
  }
  const base = trimmed.slice(lastSep + 1)
  return base || trimmed
}

export function formatLifecycleLabel(state: LspEffectiveLifecycleState, t: Translate): string {
  switch (state) {
    case 'starting':
      return t('editor.lspStatus.state.starting', 'Starting')
    case 'indexing':
      return t('editor.lspStatus.state.indexing', 'Indexing')
    case 'ready':
      return t('editor.lspStatus.state.ready', 'Ready')
    case 'degraded':
      return t('editor.lspStatus.state.degraded', 'Degraded')
    case 'error':
      return t('editor.lspStatus.state.error', 'Error')
  }
}

export function formatTrustLabel(trustedWorkspace: boolean, t: Translate): string {
  return trustedWorkspace
    ? t('editor.lspStatus.trust.trusted', 'Trusted')
    : t('editor.lspStatus.trust.restricted', 'Restricted static mode')
}

export function formatProgressSummary(
  progress: LspWorkDoneProgressPayload,
  t: Translate
): {
  title: string
  message: string | null
  percentage: number | null
} {
  const title = progress.title?.trim() || t('editor.lspStatus.state.indexing', 'Indexing')
  const message = progress.message?.trim() || null
  const percentage = clampProgressPercentage(progress.percentage)
  return { title, message, percentage }
}

function formatServerNames(sessions: readonly LspSessionStatusSnapshot[]): string {
  const seen = new Set<string>()
  const names: string[] = []
  for (const session of sessions) {
    const label = session.displayName.trim() || session.serverId
    if (!seen.has(label)) {
      seen.add(label)
      names.push(label)
    }
  }
  if (names.length <= 2) {
    return names.join(' + ')
  }
  return `${names[0]} + ${names[1]} +${names.length - 2}`
}

export type AggregateLspSummary = {
  overallState: LspEffectiveLifecycleState
  serverNamesLabel: string
  hasRestrictedWorkspace: boolean
  triggerText: string
  progressPercentage: number | null
  tooltipHeading: string
  tooltipDetail: string | null
  ariaLabel: string
}

export function getAggregateLspSummary(
  sessions: readonly LspSessionStatusSnapshot[],
  t: Translate
): AggregateLspSummary {
  let overallState: LspEffectiveLifecycleState = 'ready'
  let primarySession = sessions[0]
  for (const session of sessions) {
    const state = getEffectiveSessionState(session)
    if (STATE_PRIORITY[state] > STATE_PRIORITY[overallState]) {
      overallState = state
      primarySession = session
    }
  }

  const serverNamesLabel = formatServerNames(sessions)
  const hasRestrictedWorkspace = sessions.some((session) => !session.trustedWorkspace)
  const primaryName = primarySession?.displayName.trim() || primarySession?.serverId || ''

  let triggerText = serverNamesLabel
  let progressPercentage: number | null = null
  let tooltipDetail: string | null = null

  if (overallState === 'starting') {
    triggerText = t('editor.lspStatus.triggerStarting', 'Starting {{servers}}…', {
      servers: serverNamesLabel
    })
  } else if (overallState === 'indexing') {
    const activeProgress =
      primarySession?.progress && primarySession.progress.kind !== 'end'
        ? primarySession.progress
        : null
    if (activeProgress) {
      const formatted = formatProgressSummary(activeProgress, t)
      progressPercentage = formatted.percentage
      if (formatted.percentage !== null) {
        triggerText = `${formatted.title} ${formatted.percentage}%`
        tooltipDetail = formatted.message
          ? `${primaryName}: ${formatted.title} — ${formatted.message} (${formatted.percentage}%)`
          : `${primaryName}: ${formatted.title} (${formatted.percentage}%)`
      } else if (formatted.message) {
        triggerText = formatted.message
        tooltipDetail = `${primaryName}: ${formatted.title} — ${formatted.message}`
      } else {
        triggerText = `${formatted.title}…`
        tooltipDetail = `${primaryName}: ${formatted.title}`
      }
    } else {
      triggerText = t('editor.lspStatus.triggerIndexing', 'Indexing {{servers}}…', {
        servers: serverNamesLabel
      })
    }
  } else if (overallState === 'degraded') {
    triggerText = t('editor.lspStatus.triggerDegraded', '{{servers}} · Degraded', {
      servers: serverNamesLabel
    })
    tooltipDetail = primarySession?.errorMessage?.trim() || null
  } else if (overallState === 'error') {
    triggerText = t('editor.lspStatus.triggerError', '{{servers}} · Error', {
      servers: serverNamesLabel
    })
    tooltipDetail = primarySession?.errorMessage?.trim() || null
  } else if (hasRestrictedWorkspace) {
    tooltipDetail = t(
      'editor.lspStatus.trust.restrictedHint',
      'Restricted static mode — workspace is untrusted'
    )
  }

  const stateLabel = formatLifecycleLabel(overallState, t)
  const tooltipHeading = t('editor.lspStatus.tooltipHeading', '{{servers}} · {{state}}', {
    servers: serverNamesLabel,
    state: stateLabel
  })
  const ariaLabel = t('editor.lspStatus.ariaLabel', 'Language server: {{servers}}, {{state}}', {
    servers: serverNamesLabel,
    state: stateLabel
  })

  return {
    overallState,
    serverNamesLabel,
    hasRestrictedWorkspace,
    triggerText,
    progressPercentage,
    tooltipHeading,
    tooltipDetail,
    ariaLabel
  }
}

export async function runLspRestartWithPending(params: {
  run: () => Promise<void>
  restartFailureFallback: string
  isMounted: () => boolean
  onError: (message: string) => void
  onFinally: () => void
}): Promise<void> {
  try {
    await params.run()
  } catch (error) {
    if (params.isMounted()) {
      params.onError(error instanceof Error ? error.message : params.restartFailureFallback)
    }
  } finally {
    params.onFinally()
  }
}
