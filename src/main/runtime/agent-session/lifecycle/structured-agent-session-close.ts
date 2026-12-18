import type { StructuredAgentSessionCloseWork } from '../../../native-chat/agent-session-wire/termination/structured-agent-session-close-work'
import type { StructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-host'
import { getStructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { runsForBot } from '../../../bots/bot-session-tabs'
import type { StructuredAgentSessionCloseCause } from '../../../native-chat/agent-session-wire/termination/structured-agent-session-host-lifetime'
import {
  observeStructuredSession,
  structuredSessionCloseSettled
} from '../../orchestration/terminal-authority/structured-sessions/structured-worker-authority'

export type StructuredSessionSurfaceRuntime = Pick<
  OrcaRuntimeService,
  | 'currentLocalStructuredSessionPresentation'
  | 'captureStructuredAgentSessionPresentation'
  | 'retireStructuredAgentSessionTabFromSnapshot'
  | 'removeCapturedStructuredSessionSavedTabs'
>

export type StructuredSessionSurface = {
  tableId: string | null
  presentation?: ReturnType<
    StructuredSessionSurfaceRuntime['captureStructuredAgentSessionPresentation']
  >
}

export type StructuredAgentSessionCloseOutcome = {
  stopped: boolean
  closeAttempted: boolean
  reason?: string
  whenStartEnds?: Promise<boolean>
}

export type StructuredAgentSessionCloseOptions = {
  runtime?: StructuredSessionSurfaceRuntime
  surface?: StructuredSessionSurface | null
  afterClose?: () => void
  admitClose?: (work: StructuredAgentSessionCloseWork) => boolean
  expectedHost?: StructuredAgentSessionHost
}

export const STARTING_AGENT_STOPPED_REASON =
  'Its agent was still starting; Orca cancelled the start.'

export const STARTING_AGENT_STOPPING_REASON =
  'Its agent was still starting; Orca will close it as soon as it comes up.'

const closeFailed = (
  closeAttempted: boolean,
  reason: string,
  whenStartEnds?: Promise<boolean>
): StructuredAgentSessionCloseOutcome => ({
  stopped: false,
  closeAttempted,
  reason,
  ...(whenStartEnds ? { whenStartEnds } : {})
})

const warnClose = (
  host: StructuredAgentSessionHost,
  scope: string,
  sessionId: string,
  message: string,
  error: unknown
): void => host.deps.logger.warn(message, { scope, sessionId, error })

export async function closeStructuredAgentSessionChild(
  sessionId: string,
  options: StructuredAgentSessionCloseOptions = {}
): Promise<StructuredAgentSessionCloseOutcome> {
  const { expectedHost, admitClose, runtime } = options
  const installedHost = getStructuredAgentSessionHost()
  if (!installedHost || (expectedHost !== undefined && installedHost !== expectedHost)) {
    const why = expectedHost
      ? 'The expected structured agent-session host is no longer installed'
      : 'The structured agent-session host is not installed'
    return closeFailed(false, `${why}; no session was closed.`)
  }
  const host = expectedHost ?? installedHost
  const hostMatches = () =>
    expectedHost === undefined || getStructuredAgentSessionHost() === expectedHost
  const surface =
    options.surface === undefined
      ? captureStructuredSessionSurface(host, sessionId, runtime)
      : options.surface
  const startingOrWindingDown = () =>
    host.reads.agentStarting(sessionId) || host.reads.startWindingDown(sessionId)
  const wasStarting = startingOrWindingDown()
  let admitted = admitClose === undefined
  const effectiveAdmitClose =
    admitClose !== undefined || expectedHost !== undefined
      ? (work: StructuredAgentSessionCloseWork): boolean => {
          admitted = hostMatches() && (admitClose ? admitClose(work) : true)
          return admitted
        }
      : undefined
  let closeFailure: string | undefined
  try {
    await host.close(sessionId, 'evict', effectiveAdmitClose)
  } catch (error) {
    closeFailure = error instanceof Error ? error.message : String(error)
  } finally {
    if (admitted && hostMatches()) {
      options.afterClose?.()
    }
  }
  if (!hostMatches()) {
    return closeFailed(
      true,
      'The expected structured agent-session host was replaced during close.'
    )
  }
  if (
    admitted &&
    (wasStarting || startingOrWindingDown()) &&
    closeFailure === undefined &&
    !structuredSessionCloseSettled(sessionId)
  ) {
    return closeFailed(
      true,
      STARTING_AGENT_STOPPING_REASON,
      settleCancelledStart(host, sessionId, surface, runtime, expectedHost)
    )
  }
  if (!admitted || !structuredSessionCloseSettled(sessionId)) {
    const reason =
      closeFailure ??
      observeStructuredSession(sessionId).reason ??
      'The structured session is still attached after close.'
    return closeFailed(true, reason)
  }
  await retireCapturedStructuredSessionSurface(host, sessionId, surface, runtime)
  return {
    stopped: true,
    closeAttempted: true,
    ...(wasStarting ? { reason: STARTING_AGENT_STOPPED_REASON } : {})
  }
}

async function settleCancelledStart(
  host: StructuredAgentSessionHost,
  sessionId: string,
  surface: StructuredSessionSurface | null,
  runtime: StructuredSessionSurfaceRuntime | undefined,
  expectedHost?: StructuredAgentSessionHost
): Promise<boolean> {
  try {
    await host.reads.startAttemptsEnded(sessionId)
    if (
      (expectedHost !== undefined && getStructuredAgentSessionHost() !== expectedHost) ||
      !structuredSessionCloseSettled(sessionId)
    ) {
      return false
    }
    await retireCapturedStructuredSessionSurface(host, sessionId, surface, runtime)
    return true
  } catch (error) {
    warnClose(host, 'cancelled-start-close', sessionId, 'settling a cancelled start failed', error)
    return false
  }
}

export function captureStructuredSessionSurface(
  host: StructuredAgentSessionHost,
  sessionId: string,
  runtime?: StructuredSessionSurfaceRuntime
): StructuredSessionSurface | null {
  try {
    return {
      tableId: host.getSessionTabId(sessionId),
      ...(runtime
        ? { presentation: runtime.captureStructuredAgentSessionPresentation(sessionId) }
        : {})
    }
  } catch (error) {
    warnClose(
      host,
      'tab-close-capture',
      sessionId,
      'reading the closing chat surface failed',
      error
    )
    return null
  }
}

export function structuredSessionSurfaceIsCurrent(
  host: StructuredAgentSessionHost,
  sessionId: string,
  surface: StructuredSessionSurface | null,
  runtime?: StructuredSessionSurfaceRuntime,
  hidden = false
): boolean {
  if (!surface) {
    return false
  }
  try {
    if (host.getSessionTabId(sessionId) !== (hidden ? null : surface.tableId)) {
      return false
    }
    if (!surface.presentation || !runtime) {
      return !surface.presentation && !runtime
    }
    const raw = runtime.currentLocalStructuredSessionPresentation(sessionId)
    const cap = surface.presentation.raw
    return (
      raw === null || (cap !== null && raw.worktreeId === cap.worktreeId && raw.tabId === cap.tabId)
    )
  } catch {
    return false
  }
}

export async function retireCapturedStructuredSessionSurface(
  host: StructuredAgentSessionHost,
  sessionId: string,
  surface: StructuredSessionSurface | null,
  runtime?: StructuredSessionSurfaceRuntime,
  background = false
): Promise<{ committed: boolean; error?: unknown }> {
  const isInlineChat = host.deps?.store?.getConversation?.(sessionId)?.purpose === 'inline-chat'
  const current = (hidden = false) =>
    structuredSessionSurfaceIsCurrent(host, sessionId, surface, runtime, hidden)
  if ((isInlineChat && host.getSessionTabId(sessionId) === null) || !current()) {
    return { committed: false }
  }
  let committed = false
  let failure: unknown
  const obsolete = new Error('Chat tab was replaced')
  try {
    await host.setSessionTabVisibility(sessionId, false, undefined, {
      deferHiddenNotice: true,
      ...(background || isInlineChat ? { background: true } : {}),
      check: () => {
        if (!current()) {
          throw obsolete
        }
      }
    })
    committed = true
  } catch (error) {
    if (error === obsolete || !current()) {
      return { committed: false }
    }
    failure = error
    warnClose(host, 'tab-close-hide', sessionId, 'recording a closed chat tab failed', error)
  }
  if (!current(committed)) {
    return { committed: false }
  }
  const presentation = surface?.presentation
  try {
    if (presentation?.raw) {
      runtime?.retireStructuredAgentSessionTabFromSnapshot(
        sessionId,
        presentation.raw.tabId,
        presentation.raw.worktreeId
      )
    }
    if (committed && current(true)) {
      if (presentation) {
        runtime?.removeCapturedStructuredSessionSavedTabs(sessionId, presentation.saved)
      }
      host.notifySessionTabHidden?.(sessionId)
    }
  } catch (error) {
    warnClose(
      host,
      'tab-close-presentation-cleanup',
      sessionId,
      'cleaning up a closed chat presentation failed',
      error
    )
  }
  return { committed, ...(failure === undefined ? {} : { error: failure }) }
}

export function captureInstalledStructuredSessionSurface(
  sessionId: string,
  runtime: StructuredSessionSurfaceRuntime
): StructuredSessionSurface | null {
  const host = getStructuredAgentSessionHost()
  return host ? captureStructuredSessionSurface(host, sessionId, runtime) : null
}

/** Phone closes and cancelled creates admit the captured surface before stopping its provider. */
export async function closeCapturedStructuredSession(
  host: StructuredAgentSessionHost,
  sessionId: string,
  cause: StructuredAgentSessionCloseCause,
  surface: StructuredSessionSurface | null,
  runtime: StructuredSessionSurfaceRuntime & Partial<Pick<OrcaRuntimeService, 'bots'>>
): Promise<boolean> {
  const isCurrent = (hidden = false) =>
    !surface || structuredSessionSurfaceIsCurrent(host, sessionId, surface, runtime, hidden)
  if (!isCurrent()) {
    return false
  }
  const keepRunning =
    cause === 'user-close' && Boolean(runtime.bots && runsForBot(runtime.bots, sessionId))
  const { committed } = await retireCapturedStructuredSessionSurface(
    host,
    sessionId,
    surface,
    runtime,
    keepRunning
  )
  if (!isCurrent(committed)) {
    return false
  }
  if (!keepRunning) {
    await host.close(sessionId, cause)
  }
  return committed
}
