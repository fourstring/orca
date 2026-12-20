import {
  REMOTE_UPDATE_CHATS_UNCOUNTED_ERROR,
  type RemoteServerUpdateRestartImpact,
  type RemoteServerUpdateStoppedChat
} from '../../../../shared/remote-runtime/host-catalog/remote-server-update'
import { inProcessTerminalPtyIds } from '../../../ipc/pty/provider/kill-all'
import { getStructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  hasAttachedProviderRelay,
  providerRelayHandedOffAtQuit
} from '../../../provider-relay/app-provider-relays'
import { plainSshTerminalTargetIds } from '../../../ssh/plain-ssh-terminal/plain-ssh-terminal-sessions'
import { getSshTargetRegistryStore } from '../../../ssh/targets/ssh-target-registry'

export type UpdateRestartNativeChatImpact = {
  /** Confirmable visible chats whose running or starting agent quit/restart would stop. */
  confirmableChats: RemoteServerUpdateStoppedChat[]
  /** Stoppable hidden/private or unlisted starting sessions that cannot be confirmed individually, or null if unreadable. */
  unconfirmableCount: number | null
  /** Loaded chats kept across restart by a provider relay (survive quit). */
  keptCount: number
}

/** Single source of truth for native chats stopped vs kept by a host restart; unreadable host state fails closed. */
export function inspectUpdateRestartNativeChats(): UpdateRestartNativeChatImpact {
  try {
    const host = getStructuredAgentSessionHost()
    if (!host) {
      return { confirmableChats: [], unconfirmableCount: 0, keptCount: 0 }
    }
    const confirmableChats =
      typeof host.reads?.agentsStoppedByQuit === 'function'
        ? host.reads.agentsStoppedByQuit()
        : null
    if (!Array.isArray(confirmableChats)) {
      return { confirmableChats: [], unconfirmableCount: null, keptCount: 0 }
    }
    const totalCount = host.chatSessionCount()
    if (!Number.isInteger(totalCount) || totalCount < 0) {
      return { confirmableChats: [], unconfirmableCount: null, keptCount: 0 }
    }
    if (totalCount === 0 && confirmableChats.length === 0) {
      return { confirmableChats: [], unconfirmableCount: 0, keptCount: 0 }
    }
    if (typeof host.loadedSessionIds !== 'function') {
      return { confirmableChats, unconfirmableCount: null, keptCount: 0 }
    }
    const loadedIds = new Set(host.loadedSessionIds())
    const confirmableIds = new Set(confirmableChats.map((chat) => chat.sessionId))
    const getConversation =
      typeof host.deps?.store?.getConversation === 'function'
        ? (sessionId: string) => host.deps.store.getConversation(sessionId)
        : null

    let unconfirmableLoadedCount = 0
    let keptLoadedCount = 0
    for (const sessionId of loadedIds) {
      if (confirmableIds.has(sessionId)) {
        continue
      }
      if (getConversation) {
        if (getConversation(sessionId)?.purpose === 'inline-chat') {
          unconfirmableLoadedCount += 1
        } else {
          // Loaded non-inline-chat sessions omitted by agentsStoppedByQuit() are kept by quitKeepsStructuredAgent().
          keptLoadedCount += 1
        }
      } else if (providerRelayHandedOffAtQuit(sessionId) || hasAttachedProviderRelay(sessionId)) {
        keptLoadedCount += 1
      } else {
        unconfirmableLoadedCount += 1
      }
    }

    const startingOnlyCount = Math.max(0, totalCount - loadedIds.size)
    let confirmableStartingCount = 0
    for (const sessionId of confirmableIds) {
      if (!loadedIds.has(sessionId)) {
        confirmableStartingCount += 1
      }
    }
    const unconfirmableStartingCount = Math.max(0, startingOnlyCount - confirmableStartingCount)
    return {
      confirmableChats,
      unconfirmableCount: unconfirmableLoadedCount + unconfirmableStartingCount,
      keptCount: keptLoadedCount
    }
  } catch {
    return { confirmableChats: [], unconfirmableCount: null, keptCount: 0 }
  }
}

/** Names what an update restart would stop, using quit's own keep-or-stop rule. Reads memory only. */
export function readUpdateRestartImpact(): RemoteServerUpdateRestartImpact {
  const nativeChats = inspectUpdateRestartNativeChats()
  if (nativeChats.unconfirmableCount === null) {
    throw new Error(REMOTE_UPDATE_CHATS_UNCOUNTED_ERROR)
  }
  return {
    chats: nativeChats.confirmableChats,
    ...(nativeChats.unconfirmableCount > 0
      ? { unconfirmableActiveChatCount: nativeChats.unconfirmableCount }
      : {}),
    // Clients already hold terminal.list rows, so ids suffice; daemon terminals survive and aren't here.
    terminalPtyIds: inProcessTerminalPtyIds(),
    // Not in terminal.list and never restored, so they are named here.
    plainSshTerminals: plainSshTerminalTargetIds().map((targetId) => ({
      targetId,
      label: getSshTargetRegistryStore()?.getTarget(targetId)?.label ?? null
    }))
  }
}
