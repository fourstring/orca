import {
  REMOTE_UPDATE_CHATS_RUNNING_ERROR,
  REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR,
  type RemoteServerUpdateInstallOptions,
  type RemoteServerUpdateInstallResult,
  type RemoteServerUpdateRestartImpact
} from '../host-catalog/remote-server-update'
import {
  describeRemoteServerUpdateError,
  type RemoteServerUpdateEntry,
  type RemoteServerUpdateTransport
} from './remote-server-update-entry'

export type RestartImpactTransport = Pick<
  RemoteServerUpdateTransport,
  'getRestartImpact' | 'describeError' | 'install'
>

const hasErrorCode = (error: unknown, code: string): boolean => {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === code) {
    return true
  }
  return error instanceof Error && error.message === code
}

export const isChatsRunningRestartError = (error: unknown): boolean =>
  hasErrorCode(error, REMOTE_UPDATE_CHATS_RUNNING_ERROR)

export const isChatsUnconfirmableRestartError = (error: unknown): boolean =>
  hasErrorCode(error, REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR)

export function unconfirmableActiveChatCountOf(
  impact: RemoteServerUpdateRestartImpact | null | undefined
): number {
  const count = impact?.unconfirmableActiveChatCount
  return typeof count === 'number' && Number.isInteger(count) && count > 0 ? count : 0
}

export async function readRestartImpactIfSupported(
  transport: Pick<RemoteServerUpdateTransport, 'getRestartImpact'>,
  environmentId: string
): Promise<RemoteServerUpdateRestartImpact | null> {
  if (!transport.getRestartImpact) {
    return null
  }
  try {
    const impact = await transport.getRestartImpact(environmentId)
    return impact && Array.isArray(impact.chats) ? impact : null
  } catch (error) {
    if (hasErrorCode(error, 'method_not_found')) {
      return null
    }
    throw error
  }
}

export function allActiveChatsConfirmed(
  chatIds: readonly string[],
  confirmed: readonly string[] | undefined
): boolean {
  if (chatIds.length === 0) {
    return true
  }
  if (!confirmed?.length) {
    return false
  }
  const confirmedSet = new Set(confirmed)
  return chatIds.every((id) => confirmedSet.has(id))
}

export function heldForActiveChats(
  entry: RemoteServerUpdateEntry,
  transport: Pick<RemoteServerUpdateTransport, 'describeError'>,
  chatIds: readonly string[]
): RemoteServerUpdateEntry {
  return {
    ...entry,
    phase: 'available',
    progress: null,
    activeChatCount: chatIds.length,
    unconfirmableActiveChatCount: undefined,
    confirmActiveChatIds: [...chatIds],
    error: describeRemoteServerUpdateError(transport, new Error(REMOTE_UPDATE_CHATS_RUNNING_ERROR))
  }
}

export function heldForUnconfirmableChats(
  entry: RemoteServerUpdateEntry,
  transport: Pick<RemoteServerUpdateTransport, 'describeError'>,
  unconfirmableCount: number,
  confirmableCount = 0
): RemoteServerUpdateEntry {
  return {
    ...entry,
    phase: 'available',
    progress: null,
    activeChatCount: unconfirmableCount + confirmableCount,
    unconfirmableActiveChatCount: unconfirmableCount,
    confirmActiveChatIds: undefined,
    error: describeRemoteServerUpdateError(
      transport,
      new Error(REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR)
    )
  }
}

export async function requestRemoteServerInstallOrHold(
  entry: RemoteServerUpdateEntry,
  transport: RestartImpactTransport,
  confirmedActiveChatIds?: readonly string[]
): Promise<
  | { state: 'held'; entry: RemoteServerUpdateEntry }
  | { state: 'restarting'; install: RemoteServerUpdateInstallResult }
> {
  const impact = await readRestartImpactIfSupported(transport, entry.environmentId)
  const activeChatIds = impact?.chats.map((chat) => chat.sessionId) ?? []
  const unconfirmableCount = unconfirmableActiveChatCountOf(impact)
  if (unconfirmableCount > 0) {
    return {
      state: 'held',
      entry: heldForUnconfirmableChats(entry, transport, unconfirmableCount, activeChatIds.length)
    }
  }
  if (activeChatIds.length > 0 && !allActiveChatsConfirmed(activeChatIds, confirmedActiveChatIds)) {
    return { state: 'held', entry: heldForActiveChats(entry, transport, activeChatIds) }
  }
  const confirmedSet = new Set(confirmedActiveChatIds ?? [])
  const verifiedConfirmedIds =
    impact !== null ? activeChatIds.filter((id) => confirmedSet.has(id)) : [...confirmedSet]
  const expectedVersion = entry.targetVersion?.trim() || undefined
  const installParams: RemoteServerUpdateInstallOptions | undefined =
    expectedVersion || verifiedConfirmedIds.length
      ? {
          ...(expectedVersion ? { expectedVersion } : {}),
          ...(verifiedConfirmedIds.length ? { confirmedActiveChatIds: verifiedConfirmedIds } : {})
        }
      : undefined
  try {
    return {
      state: 'restarting',
      install: await transport.install(entry.environmentId, installParams)
    }
  } catch (error) {
    if (isChatsUnconfirmableRestartError(error)) {
      const latest = await readRestartImpactIfSupported(transport, entry.environmentId).catch(
        () => null
      )
      return {
        state: 'held',
        entry: heldForUnconfirmableChats(
          entry,
          transport,
          Math.max(1, unconfirmableActiveChatCountOf(latest)),
          latest?.chats.length ?? 0
        )
      }
    }
    if (isChatsRunningRestartError(error)) {
      // A chat started under restart admission: re-read current active chats so the user can stop or confirm them.
      const latest = await readRestartImpactIfSupported(transport, entry.environmentId).catch(
        () => null
      )
      const latestUnconfirmable = unconfirmableActiveChatCountOf(latest)
      const latestIds = latest?.chats.map((chat) => chat.sessionId) ?? []
      if (latestUnconfirmable > 0) {
        return {
          state: 'held',
          entry: heldForUnconfirmableChats(entry, transport, latestUnconfirmable, latestIds.length)
        }
      }
      if (latestIds.length > 0) {
        // Avoid an unwinnable loop if a server rejects even after every listed visible chat was confirmed.
        if (allActiveChatsConfirmed(latestIds, confirmedActiveChatIds)) {
          return {
            state: 'held',
            entry: heldForUnconfirmableChats(entry, transport, 1, latestIds.length)
          }
        }
        return { state: 'held', entry: heldForActiveChats(entry, transport, latestIds) }
      }
    }
    throw error
  }
}
