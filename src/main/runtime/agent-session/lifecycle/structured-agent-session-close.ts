import type { StructuredAgentSessionCloseWork } from '../../../native-chat/agent-session-wire/termination/structured-agent-session-close-work'
import type { StructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-host'
import { getStructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../../orca-runtime'
import { prepareClosingBotSideChatHandover } from '../../../bots/bot-side-chat-handover'
import * as workerAuthority from '../../orchestration/terminal-authority/structured-sessions/structured-worker-authority'
import { isHeldInChatTab } from './structured-agent-session-tab-guard'

export { isHeldInChatTab }

export type StructuredAgentSessionCloseOutcome = {
  stopped: boolean
  closeAttempted: boolean
  reason?: string
  whenStartEnds?: Promise<boolean>
}

export type StructuredSessionSurfaceRuntime = Pick<
  OrcaRuntimeService,
  | 'currentLocalStructuredSessionPresentation'
  | 'captureStructuredAgentSessionPresentation'
  | 'retireStructuredAgentSessionTabFromSnapshot'
  | 'removeCapturedStructuredSessionSavedTabs'
  | 'chatTabPersonOf'
  | 'chatTabPeople'
  | 'closeChatTabs'
>

export type StructuredSessionSurface = {
  tableId: string | null
  personList?: string
  presentation?: ReturnType<
    StructuredSessionSurfaceRuntime['captureStructuredAgentSessionPresentation']
  >
}

export type StructuredAgentSessionCloseOptions = {
  runtime?: StructuredSessionSurfaceRuntime
  surface?: StructuredSessionSurface | null
  afterClose?: () => void
  admitClose?: (work: StructuredAgentSessionCloseWork) => boolean
  keepPersonInputAfter?: number
  closesHeldTab?: true
  skipBotHandover?: boolean
  chatGone?: true
  expectedHost?: StructuredAgentSessionHost
}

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
) => host.deps.logger.warn(message, { scope, sessionId, error })

type CloseSettleArgs = {
  host: StructuredAgentSessionHost
  sessionId: string
  surface: StructuredSessionSurface | null
  runtime?: StructuredSessionSurfaceRuntime
  chatGone?: true
  handOver: (() => Promise<unknown>) | null
  expectedHost?: StructuredAgentSessionHost
}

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
  const handOver = prepareClosingBotSideChatHandover(
    host,
    sessionId,
    runtime,
    options.skipBotHandover
  )
  const startingOrWindingDown = () =>
    host.reads.agentStarting(sessionId) || host.reads.startWindingDown(sessionId)
  const wasStarting = startingOrWindingDown()
  let admitted = admitClose === undefined
  const admit =
    admitClose !== undefined || expectedHost !== undefined
      ? (work: StructuredAgentSessionCloseWork) =>
          (admitted =
            hostMatches() &&
            (!admitClose ||
              ((options.closesHeldTab === true ||
                !isHeldInChatTab(host.deps.store, sessionId, runtime)) &&
                admitClose(work))))
      : undefined
  let closeFailure: string | undefined
  try {
    await host.close(sessionId, 'evict', admit, options.keepPersonInputAfter)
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
  const settleArgs: CloseSettleArgs = {
    host,
    sessionId,
    surface,
    runtime,
    chatGone: options.chatGone,
    handOver,
    expectedHost
  }
  if (
    admitted &&
    (wasStarting || startingOrWindingDown()) &&
    closeFailure === undefined &&
    !workerAuthority.structuredSessionCloseSettled(sessionId)
  ) {
    return closeFailed(true, STARTING_AGENT_STOPPING_REASON, settleCancelledStart(settleArgs))
  }
  if (!admitted || !workerAuthority.structuredSessionCloseSettled(sessionId)) {
    const reason =
      closeFailure ??
      workerAuthority.observeStructuredSession(sessionId).reason ??
      'The structured session is still attached after close.'
    return closeFailed(true, reason)
  }
  await finishCloseTeardown(settleArgs)
  return {
    stopped: true,
    closeAttempted: true,
    ...(wasStarting ? { reason: STARTING_AGENT_STOPPED_REASON } : {})
  }
}

export const STARTING_AGENT_STOPPED_REASON =
  'Its agent was still starting; Orca cancelled the start.'

export const STARTING_AGENT_STOPPING_REASON =
  'Its agent was still starting; Orca will close it as soon as it comes up.'

async function finishCloseTeardown(args: CloseSettleArgs): Promise<void> {
  const { host, sessionId, surface, runtime, chatGone, handOver } = args
  const person =
    runtime && !chatGone ? (runtime.chatTabPersonOf?.(sessionId) ?? 'no-one') : 'no-one'
  const closed =
    !runtime?.closeChatTabs || !runtime.chatTabPeople
      ? { hostList: true }
      : await runtime.closeChatTabs({
          people: person === 'no-one' ? runtime.chatTabPeople(sessionId) : [person],
          sessionId
        })
  if (closed.hostList) {
    await retireCapturedStructuredSessionSurface(host, sessionId, surface, runtime)
  }
  await handOver?.()
}

async function settleCancelledStart(args: CloseSettleArgs): Promise<boolean> {
  const { host, sessionId, expectedHost } = args
  try {
    await host.reads.startAttemptsEnded(sessionId)
    if (
      (expectedHost !== undefined && getStructuredAgentSessionHost() !== expectedHost) ||
      !workerAuthority.structuredSessionCloseSettled(sessionId)
    ) {
      return false
    }
    await finishCloseTeardown(args)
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
      ...(runtime && { presentation: runtime.captureStructuredAgentSessionPresentation(sessionId) })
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
  const pres = surface?.presentation
  try {
    if (pres?.raw) {
      const { tabId, worktreeId } = pres.raw
      runtime?.retireStructuredAgentSessionTabFromSnapshot(sessionId, tabId, worktreeId)
    }
    if (committed && current(true)) {
      if (pres) {
        runtime?.removeCapturedStructuredSessionSavedTabs(sessionId, pres.saved)
      }
      host.notifySessionTabHidden?.(sessionId)
    }
  } catch (error) {
    const msg = 'cleaning up a closed chat presentation failed'
    warnClose(host, 'tab-close-presentation-cleanup', sessionId, msg, error)
  }
  return { committed, ...(failure === undefined ? {} : { error: failure }) }
}

export const captureInstalledStructuredSessionSurface = (
  sessionId: string,
  runtime: StructuredSessionSurfaceRuntime
): StructuredSessionSurface | null => {
  const host = getStructuredAgentSessionHost()
  return host ? captureStructuredSessionSurface(host, sessionId, runtime) : null
}
