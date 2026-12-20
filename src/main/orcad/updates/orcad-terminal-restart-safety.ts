import {
  REMOTE_UPDATE_CHATS_RUNNING_ERROR,
  REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR,
  REMOTE_UPDATE_CHATS_UNCOUNTED_ERROR
} from '../../../shared/remote-runtime/host-catalog/remote-server-update'
import type { OrcadTerminalCensus } from '../../../shared/remote-runtime/orcad-lifecycle/orcad-terminal-census'
import {
  assessOrcadLiveDaemonCrossing,
  describeDaemonProtocols,
  type OrcadDaemonProtocolFacts
} from '../../managed-server/activation/orcad-daemon-protocol-crossing'
import {
  daemonRuntimeDirFor,
  relayRuntimeDirFor
} from '../../daemon/endpoint/publication/daemon-runtime-dir'
import { listLiveDaemonGenerations } from '../../daemon/launch/daemon-generation-liveness'
import { inspectUpdateRestartNativeChats } from '../../runtime/hosts/management/update-restart-impact'
import { collectOrcadTerminalCensus } from '../diagnostics/orcad-terminal-census'
import { getOrcadStopTerminalAdmission } from '../host-lifecycle/managed-stop/orcad-stop-terminal-admission'

export type OrcadNativeChatActivity = {
  /** Stoppable active native chats (confirmable + unconfirmable), or null when unreadable. */
  count: number | null
  /** Confirmable visible stoppable chat session IDs, or null if unreadable. */
  sessionIds: readonly string[] | null
  /** Stoppable hidden/private or unlisted starting sessions that cannot be confirmed individually. */
  unconfirmableCount?: number
  /** Active chats kept by a provider relay across restart (survive quit). */
  keptCount?: number
}

/** Read current native chat restart risk using the exact same keep-or-stop classification as updater.restartImpact. */
export function inspectOrcadNativeChatActivity(): OrcadNativeChatActivity {
  const impact = inspectUpdateRestartNativeChats()
  if (impact.unconfirmableCount === null) {
    return { count: null, sessionIds: null }
  }
  const sessionIds = [...new Set(impact.confirmableChats.map((chat) => chat.sessionId))].sort()
  return {
    count: sessionIds.length + impact.unconfirmableCount,
    sessionIds,
    unconfirmableCount: impact.unconfirmableCount,
    keptCount: impact.keptCount
  }
}

/** Refuse restarting past stoppable, unconfirmable, or uncounted native chats unless every confirmable stoppable chat ID is explicitly confirmed. */
export function assertOrcadNativeChatsRestartSafe(options: {
  chatSessions?: number | null
  confirmedActiveChatIds?: readonly string[]
  inspectChatActivity?: () => OrcadNativeChatActivity
}): void {
  const liveActivity = (options.inspectChatActivity ?? inspectOrcadNativeChatActivity)()
  if (options.chatSessions === null || liveActivity.count === null) {
    throw new Error(REMOTE_UPDATE_CHATS_UNCOUNTED_ERROR)
  }
  const unconfirmableCount = liveActivity.unconfirmableCount ?? 0
  if (!Number.isInteger(unconfirmableCount) || unconfirmableCount < 0) {
    throw new Error(REMOTE_UPDATE_CHATS_UNCOUNTED_ERROR)
  }
  if (unconfirmableCount > 0) {
    throw new Error(REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR)
  }
  const activeIds = liveActivity.sessionIds
  if (activeIds === null) {
    throw new Error(REMOTE_UPDATE_CHATS_UNCOUNTED_ERROR)
  }
  const keptCount = liveActivity.keptCount ?? 0
  const accountedTotal = liveActivity.count + keptCount
  const extraCensusChats =
    options.chatSessions !== undefined ? Math.max(0, options.chatSessions - accountedTotal) : 0
  const stoppableCount = liveActivity.count + extraCensusChats
  if (stoppableCount <= 0) {
    return
  }
  if (activeIds.length < stoppableCount) {
    throw new Error(
      extraCensusChats > 0 && liveActivity.count === 0
        ? REMOTE_UPDATE_CHATS_RUNNING_ERROR
        : REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR
    )
  }
  const confirmed = new Set(options.confirmedActiveChatIds ?? [])
  if (confirmed.size > 0 && activeIds.every((id) => confirmed.has(id))) {
    return
  }
  throw new Error(REMOTE_UPDATE_CHATS_RUNNING_ERROR)
}

/** Refuse an update that would end an in-process terminal, active/unknown native chat, or unattachable daemon terminal. */
export async function assertOrcadTerminalRestartSafe(options: {
  targetVersion: string
  candidateDaemonProtocol: OrcadDaemonProtocolFacts | null
  hostDaemonProtocols?: readonly number[] | null
  collectTerminalCensus?: (signal?: AbortSignal) => Promise<OrcadTerminalCensus>
  inspectChatActivity?: () => OrcadNativeChatActivity
  confirmedActiveChatIds?: readonly string[]
  /** Staging/download does not restart the server; restart admission always checks chats. */
  skipChatCheck?: boolean
  /** A wedged daemon answers after its own timeout, which is longer than a host stop may take. */
  signal?: AbortSignal
}): Promise<void> {
  const collectCensus =
    options.collectTerminalCensus ?? ((signal) => collectOrcadTerminalCensus(0, signal))
  const census = await untilAborted(() => collectCensus(options.signal), options.signal)
  const inProcess = census.inProcessSessions ?? 0
  if (inProcess > 0) {
    throw new Error(
      `${inProcess} terminal${inProcess === 1 ? ' runs' : 's run'} inside the orcad process ` +
        'itself because its terminal daemon is degraded or not running. Any restart ends ' +
        `${inProcess === 1 ? 'it' : 'them'}. Close ${inProcess === 1 ? 'it' : 'them'}, then update.`
    )
  }
  if (options.skipChatCheck !== true) {
    assertOrcadNativeChatsRestartSafe({
      chatSessions: census.chatSessions,
      confirmedActiveChatIds: options.confirmedActiveChatIds,
      inspectChatActivity: options.inspectChatActivity
    })
  }
  const noDaemonStarted =
    census.liveSessions === null &&
    census.inProcessSessions === 0 &&
    Array.isArray(options.hostDaemonProtocols) &&
    options.hostDaemonProtocols.length === 0
  if (noDaemonStarted || census.liveSessions === 0) {
    return
  }
  const unverifiable = `Cannot verify whether active terminal sessions would survive updating to ${options.targetVersion}. Retry once the terminal daemon is healthy or after closing active terminals.`
  if (!options.candidateDaemonProtocol) {
    throw new Error(unverifiable)
  }
  const crossing = assessOrcadLiveDaemonCrossing(
    census,
    options.candidateDaemonProtocol,
    options.hostDaemonProtocols ?? undefined
  )
  if (crossing.state === 'strands-live-terminals') {
    throw new Error(
      `Update ${options.targetVersion} cannot attach live terminal daemon (${describeDaemonProtocols(crossing.unattachable)}). Close active terminals and retry.`
    )
  }
  if (crossing.state === 'unverifiable') {
    throw new Error(unverifiable)
  }
}

/** Starts nothing once the host is stopping, and stops waiting when it stops; the wait itself may have no way to be cancelled. */
export async function untilAborted<T>(
  start: () => Promise<T>,
  signal: AbortSignal | undefined
): Promise<T> {
  if (!signal) {
    return start()
  }
  signal.throwIfAborted()
  const aborted = Promise.withResolvers<never>()
  // The loser of the race must not surface as an unhandled rejection.
  aborted.promise.catch(() => {})
  const onAbort = (): void => aborted.reject(signal.reason)
  // Listening before the work starts: the work itself may be what stops the host.
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    const work = start()
    work.catch(() => {})
    return await Promise.race([work, aborted.promise])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

/**
 * An install's last look before it stops the server: closes terminal/provider admission first, waits
 * for spawns admitted earlier, then checks daemon generations and native chat activity. Returns the
 * close for the caller to keep until exit; a refusal reopens admission. A host stop ends every
 * wait and starts no further probe.
 */
export async function closeOrcadTerminalAdmissionForRestart(options: {
  targetVersion: string
  candidateDaemonProtocol: OrcadDaemonProtocolFacts | null
  userDataPath: string
  signal?: AbortSignal
  collectTerminalCensus?: () => Promise<OrcadTerminalCensus>
  inspectChatActivity?: () => OrcadNativeChatActivity
  confirmedActiveChatIds?: readonly string[]
  listDaemonGenerations?: typeof listLiveDaemonGenerations
}): Promise<{ release: () => void }> {
  const { signal } = options
  // Closed before the count: a terminal or chat admitted after it would die with the stop, uncounted.
  const admission = getOrcadStopTerminalAdmission()
  if (!admission) {
    throw new Error('This server is still starting. Try again in a moment.')
  }
  const drained = await admission.closeAndCount({ lease: true, signal }, async () => {
    const listGenerations = options.listDaemonGenerations ?? listLiveDaemonGenerations
    const primaryDir = daemonRuntimeDirFor(options.userDataPath)
    // Staging's answer is old by now: a primary or relay daemon generation may have changed since.
    const primaryGenerations = await untilAborted(() => listGenerations(primaryDir, signal), signal)
    const relayGenerations = await untilAborted(
      () => listGenerations(relayRuntimeDirFor(primaryDir), signal),
      signal
    )
    if (!primaryGenerations || !relayGenerations) {
      throw new Error(
        `Cannot verify whether active terminal sessions would survive updating to ${options.targetVersion}. Retry once the terminal daemon is healthy or after closing active terminals.`
      )
    }
    const hostDaemonProtocols = [
      ...new Set(
        [...primaryGenerations, ...relayGenerations].map((generation) => generation.protocolVersion)
      )
    ].sort((a, b) => a - b)
    await assertOrcadTerminalRestartSafe({
      targetVersion: options.targetVersion,
      candidateDaemonProtocol: options.candidateDaemonProtocol,
      hostDaemonProtocols,
      collectTerminalCensus: options.collectTerminalCensus,
      inspectChatActivity: options.inspectChatActivity,
      confirmedActiveChatIds: options.confirmedActiveChatIds,
      signal
    })
  })
  if (!drained.settled) {
    throw new Error('A terminal is still starting on this server. Try again in a moment.')
  }
  return { release: drained.release }
}
