import {
  REMOTE_UPDATE_CHATS_RUNNING_ERROR,
  REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR,
  type RemoteServerUpdateRestartImpact
} from '../../../../../src/shared/remote-runtime/host-catalog/remote-server-update'
import {
  describeRemoteServerUpdateError,
  type RemoteServerUpdateEntry
} from '../../../../../src/shared/remote-runtime/host-updates/remote-server-update-entry'
import {
  assertMatchingRemoteRuntimeId,
  installRemoteServerUpdate,
  type RemoteServerUpdateStageTransport
} from '../../../../../src/shared/remote-runtime/host-updates/remote-server-update-stages'
import type { RpcClientContextValue } from '../../../transport/connection/rpc-client-context-contract'
import { PHONE_UPDATE_TIMING } from './host-orca-update-entry'
import { updaterRestartImpactRead } from './host-orca-update-operations'
import { connectedClient, STATUS_READ_TIMEOUT_MS } from './host-orca-update-transport'

export type HostOrcaRestartImpact =
  | { state: 'loading' }
  | {
      state: 'ready'
      impact: RemoteServerUpdateRestartImpact
      /** Confirmable chat session IDs newly active since the user's prior confirm attempt. */
      addedChatIds?: readonly string[]
      /** Server rejected install for active chats even though all listed visible chats were already confirmed (e.g. an older desktop relay stripped confirmedActiveChatIds). */
      confirmationNotAccepted?: true
      /** Server rejected install for an unconfirmable session even when the follow-up impact read reports 0. */
      unconfirmableRefusal?: true
    }
  // The host didn't say; the confirm must not read as "nothing stops".
  | {
      state: 'unknown'
      unconfirmableRefusal?: true
      confirmationNotAccepted?: true
    }

/** What a restart of the computer would stop, as it says now; unknown when it can't say. */
export async function readHostOrcaRestartImpact(
  connections: RpcClientContextValue,
  hostId: string
): Promise<Exclude<HostOrcaRestartImpact, { state: 'loading' }>> {
  try {
    const client = connectedClient(connections, hostId)
    const impact = updaterRestartImpactRead.interpret(
      await updaterRestartImpactRead.request(client, undefined, {
        timeoutMs: STATUS_READ_TIMEOUT_MS
      })
    )
    return { state: 'ready', impact }
  } catch {
    return { state: 'unknown' }
  }
}

export function unconfirmableActiveChatCount(impact: RemoteServerUpdateRestartImpact): number {
  const count = impact.unconfirmableActiveChatCount
  return typeof count === 'number' && Number.isInteger(count) && count > 0 ? count : 0
}

/** True when the impact requires stopping sessions or re-checking before another restart tap may install. */
export function isRestartImpactBlocked(impact: HostOrcaRestartImpact | null): boolean {
  if (!impact || impact.state === 'loading') {
    return false
  }
  if (impact.unconfirmableRefusal || impact.confirmationNotAccepted) {
    return true
  }
  return impact.state === 'ready' && unconfirmableActiveChatCount(impact.impact) > 0
}

export function isUnconfirmableChatRefusal(entry: RemoteServerUpdateEntry): boolean {
  return (
    (entry.phase === 'failed' || entry.phase === 'available') &&
    (entry.error === REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR ||
      (entry.unconfirmableActiveChatCount ?? 0) > 0)
  )
}

export function isRunningChatRefusal(entry: RemoteServerUpdateEntry): boolean {
  return (
    (entry.phase === 'failed' || entry.phase === 'available') &&
    !isUnconfirmableChatRefusal(entry) &&
    (entry.error === REMOTE_UPDATE_CHATS_RUNNING_ERROR ||
      (entry.confirmActiveChatIds?.length ?? 0) > 0 ||
      (entry.activeChatCount ?? 0) > 0)
  )
}

export function isChatRefusal(entry: RemoteServerUpdateEntry): boolean {
  return isUnconfirmableChatRefusal(entry) || isRunningChatRefusal(entry)
}

/** Confirmable chat session IDs present in `next` that were not listed in `shown`. */
export function newlyAddedChatIds(
  shown: HostOrcaRestartImpact | null,
  next: Exclude<HostOrcaRestartImpact, { state: 'loading' }>
): string[] {
  if (next.state !== 'ready' || next.impact.chats.length === 0) {
    return []
  }
  const shownIds =
    shown?.state === 'ready'
      ? new Set(shown.impact.chats.map((chat) => chat.sessionId))
      : new Set<string>()
  return [
    ...new Set(next.impact.chats.map((chat) => chat.sessionId).filter((id) => !shownIds.has(id)))
  ]
}

// Chats and SSH terminals are listed one by one; in-process terminals only as a count.
function namedKeys(impact: RemoteServerUpdateRestartImpact): string[] {
  return [
    ...impact.chats.map((chat) => `chat:${chat.sessionId}`),
    ...(impact.plainSshTerminals ?? []).map((terminal) => `ssh:${terminal.targetId}`)
  ]
}

/** True when everything `next` would stop was already on the confirm the user accepted. */
export function restartImpactShown(
  shown: HostOrcaRestartImpact | null,
  next: Exclude<HostOrcaRestartImpact, { state: 'loading' }>
): boolean {
  // Unconfirmable sessions or unaccepted confirmations require re-checking first, never auto-restarting.
  if (isRestartImpactBlocked(shown) || isRestartImpactBlocked(next)) {
    return false
  }
  // An unknown confirm warned generally, but newly visible chats must still be shown before confirming their IDs.
  if (shown?.state === 'unknown') {
    return next.state === 'unknown' || next.impact.chats.length === 0
  }
  if (shown?.state !== 'ready' || next.state !== 'ready') {
    return false
  }
  const listed = new Set(namedKeys(shown.impact))
  return (
    namedKeys(next.impact).every((key) => listed.has(key)) &&
    next.impact.terminalPtyIds.length <= shown.impact.terminalPtyIds.length
  )
}

/** Chat session IDs that the user explicitly saw in `shown` and that are still running in `next`. */
export function verifiedConfirmedChatIds(
  shown: HostOrcaRestartImpact | null,
  next: Exclude<HostOrcaRestartImpact, { state: 'loading' }>
): string[] {
  if (
    shown?.state !== 'ready' ||
    next.state !== 'ready' ||
    isRestartImpactBlocked(shown) ||
    isRestartImpactBlocked(next)
  ) {
    return []
  }
  const shownIds = new Set(shown.impact.chats.map((chat) => chat.sessionId))
  return [
    ...new Set(next.impact.chats.map((chat) => chat.sessionId).filter((id) => shownIds.has(id)))
  ]
}

/** Re-verifies the host is still on the same runtime and downloaded target version before forwarding chat confirmations. */
export async function verifyHostOrcaRestartTarget(
  entry: RemoteServerUpdateEntry,
  transport: Pick<RemoteServerUpdateStageTransport, 'getUpdaterStatus'>
): Promise<void> {
  const current = await transport.getUpdaterStatus(entry.environmentId, STATUS_READ_TIMEOUT_MS)
  assertMatchingRemoteRuntimeId(entry.runtimeId?.trim() || null, current.runtimeId)
  const expectedVersion = entry.targetVersion?.trim() || null
  if (!expectedVersion) {
    return
  }
  const stagedVersion =
    current.status.state === 'downloaded'
      ? current.status.version.trim()
      : current.status.state === 'error' &&
          current.status.failurePhase === 'install' &&
          current.status.version
        ? current.status.version.trim()
        : null
  if (stagedVersion === null) {
    throw new Error('remote_update_not_downloaded')
  }
  if (stagedVersion !== expectedVersion) {
    throw new Error('remote_update_version_mismatch')
  }
}

export function impactAfterChatRefusal(
  latest: Exclude<HostOrcaRestartImpact, { state: 'loading' }>,
  refusal: RemoteServerUpdateEntry,
  confirmedIds: readonly string[] | undefined,
  previous?: HostOrcaRestartImpact | null
): Exclude<HostOrcaRestartImpact, { state: 'loading' }> {
  const unconfirmable = isUnconfirmableChatRefusal(refusal)
  if (latest.state !== 'ready') {
    return unconfirmable
      ? { state: 'unknown', unconfirmableRefusal: true }
      : { state: 'unknown', confirmationNotAccepted: true }
  }
  const addedChatIds = newlyAddedChatIds(previous ?? null, latest)
  const withAdded = addedChatIds.length > 0 ? { addedChatIds } : {}
  if (unconfirmableActiveChatCount(latest.impact) > 0) {
    return { state: 'ready', impact: latest.impact, ...withAdded }
  }
  if (unconfirmable) {
    return { state: 'ready', impact: latest.impact, ...withAdded, unconfirmableRefusal: true }
  }
  const confirmed = new Set(confirmedIds ?? [])
  const alreadyCovered =
    latest.impact.chats.length > 0 &&
    latest.impact.chats.every((chat) => confirmed.has(chat.sessionId))
  if (isRunningChatRefusal(refusal) && alreadyCovered) {
    // Keep the real count (0) instead of fabricating a hidden session when a relay stripped confirmedActiveChatIds.
    return {
      state: 'ready',
      impact: latest.impact,
      ...withAdded,
      confirmationNotAccepted: true
    }
  }
  return { state: 'ready', impact: latest.impact, ...withAdded }
}

/** Runs the restart stage after verifying target, impact, and confirmed chat IDs; refreshes impact on late chat races. */
export async function runHostOrcaUpdateRestart(options: {
  connections: RpcClientContextValue
  hostId: string
  owner: RestartImpactOwner
  entry: RemoteServerUpdateEntry
  accepted: HostOrcaRestartImpact | null
  transport: RemoteServerUpdateStageTransport
  onProgress: (entry: RemoteServerUpdateEntry) => void
  showImpact: (
    readNumber: number,
    impact: Exclude<HostOrcaRestartImpact, { state: 'loading' }>
  ) => void
}): Promise<RemoteServerUpdateEntry> {
  const { connections, hostId, owner, entry, accepted, transport, onProgress, showImpact } = options
  let confirmedActiveChatIds: string[] | undefined
  let preInstallImpact: HostOrcaRestartImpact | null = accepted
  if (!entry.install) {
    try {
      await verifyHostOrcaRestartTarget(entry, transport)
    } catch (error) {
      const failed: RemoteServerUpdateEntry = {
        ...entry,
        phase: 'failed',
        progress: null,
        error: describeRemoteServerUpdateError(transport, error)
      }
      onProgress(failed)
      return failed
    }
    // Anything that would now stop and wasn't on the confirm is shown first, never restarted over.
    const readNumber = startImpactRead(owner)
    const now = await readHostOrcaRestartImpact(connections, hostId)
    if (!restartImpactShown(accepted, now)) {
      const addedChatIds = newlyAddedChatIds(accepted, now)
      showImpact(
        readNumber,
        now.state === 'ready' && addedChatIds.length > 0 ? { ...now, addedChatIds } : now
      )
      return entry
    }
    showImpact(readNumber, now)
    preInstallImpact = now
    confirmedActiveChatIds = verifiedConfirmedChatIds(accepted, now)
  }
  const outcome = await installRemoteServerUpdate(
    entry,
    transport,
    (next) => {
      if (!isChatRefusal(next)) {
        onProgress(next)
      }
    },
    {
      timing: PHONE_UPDATE_TIMING,
      // A restart already asked for is waited for again, never asked for twice.
      ...(entry.install ? { install: entry.install } : {}),
      ...(confirmedActiveChatIds?.length ? { confirmedActiveChatIds } : {})
    }
  )
  if (!entry.install && isChatRefusal(outcome)) {
    // A new chat, unconfirmable session, or unaccepted confirmation blocked admission: refresh impact.
    const readNumber = startImpactRead(owner)
    const latest = await readHostOrcaRestartImpact(connections, hostId)
    showImpact(
      readNumber,
      impactAfterChatRefusal(latest, outcome, confirmedActiveChatIds, preInstallImpact)
    )
    return entry
  }
  return outcome
}

/** Identity of one followed update: compared by reference, never read. */
export type RestartImpactOwner = Record<string, never>

// Restart-impact reads per followed update, the sheet's and Restart's recheck in one sequence.
const impactReads = new WeakMap<RestartImpactOwner, number>()

/** Numbers a restart-impact read for this update's owner. */
export function startImpactRead(owner: RestartImpactOwner): number {
  const readNumber = (impactReads.get(owner) ?? 0) + 1
  impactReads.set(owner, readNumber)
  return readNumber
}

/** Whether no read for this owner started after this one. */
export function newestImpactRead(owner: RestartImpactOwner, readNumber: number): boolean {
  return impactReads.get(owner) === readNumber
}
