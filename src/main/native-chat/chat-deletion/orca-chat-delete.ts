// The user's Delete chat: stop the chat, then one locked store commit forgets every session of its
// /clear lineage and writes its tombstone. From then on nothing opens, sends to, lists or adopts it;
// its journal rows page out in the background. Workers it started, memory, items, connector threads
// and the agent's own transcript stay.
import type { AgentSessionRecord } from '../../../shared/agent-session/lifecycle/agent-session-record'
import { isOrcaSessionId } from '../../../shared/agent-session/identity/orca-session-address'
import { isBotGroupMemberSession } from '../../../shared/bots/bot-group'
import type { OrcaChatDeleteResult } from '../../../shared/agent-session/chat-deletion/orca-chat-delete'
import { createCanonicalOrcaSessionResolver } from '../../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import { readAgentSessionRecordStore } from '../../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { dropUnreadBotRequests } from '../../runtime/rpc/methods/orchestration/messaging/bot-request-outcome'
import { closeStructuredAgentSessionChild } from '../../runtime/agent-session/lifecycle/structured-agent-session-close'
import { structuredAgentRuntimeMetadata } from '../../runtime/agent-session/installation/structured-agent-runtime-metadata'
import { botOfSession } from '../../bots/bot-session-tabs'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import type { DeletedChatConversation } from './deleted-chats'
import { getStructuredAgentSessionHost } from '../agent-session-wire/host/structured-agent-session-registry'
import { holdClosedStructuredAgentSessionSends } from '../agent-session-wire/delivery/structured-agent-session-queued-pause'
import { unsettledQueuedMessages } from '../agent-session-wire/delivery/structured-agent-session-queued-stop'
import { withdrawClientAsksOf } from '../../runtime/orchestration/federation/client-asks/client-ask-queue'
import { ORCA_SESSION_ADDRESS_PREFIX } from '../../../shared/agent-session/identity/orca-session-address-prefix'
import { retireChatRuns } from '../../runtime/orchestration/db/runs/retired-coordinator-runs'
import { codexPooledRunFromRecord } from '../../codex/app-server/shared-servers/codex-shared-server-kept-runs'
import { sharedCodexServerPool } from '../../codex/app-server/shared-servers/codex-shared-server-pool'
import {
  dropListedProviderRelay,
  keptProviderRelay,
  stopListedDedicatedProviderRelay
} from '../../provider-relay/app-provider-relays'
import { providerRelayPlacedRun } from '../../provider-relay/provider-relay-placed-records'

// A send that reopens the chat between its stop and the commit is stopped again, this many times.
const STOP_ATTEMPTS = 3

type Host = NonNullable<ReturnType<typeof getStructuredAgentSessionHost>>
type Commit = 'forgotten' | 'reopened' | 'refused' | 'worker'

export type DeleteOrcaChatOptions = {
  expectedHost?: object
  isDisposed?: () => boolean
  admitDelete?: () => boolean | Promise<boolean>
  isStillEligibleSync?: () => boolean
}

const isFencedBeforeHost = (options?: DeleteOrcaChatOptions): boolean =>
  options?.isDisposed?.() === true ||
  options?.isStillEligibleSync?.() === false ||
  (options?.expectedHost !== undefined && getStructuredAgentSessionHost() !== options.expectedHost)

const isFencedOut = (host: Host, options?: DeleteOrcaChatOptions): boolean =>
  isFencedBeforeHost(options) || host.deps.store.readOnly

async function admitDeleteStep(host: Host, options?: DeleteOrcaChatOptions): Promise<boolean> {
  if (isFencedOut(host, options)) {
    return false
  }
  if (options?.admitDelete) {
    try {
      if (!(await options.admitDelete())) {
        return false
      }
    } catch {
      return false
    }
  }
  return !isFencedOut(host, options)
}

function chatLineage(host: Host, sessionId: string) {
  const { store } = host.deps
  if (!store.getRecord(sessionId)) {
    return null
  }
  const resolve = createCanonicalOrcaSessionResolver(readAgentSessionRecordStore())
  const rootOf = (id: string) => (isOrcaSessionId(id) ? resolve(id) : id)
  const root = rootOf(sessionId)
  return {
    root,
    records: store.listRecords().filter((record) => rootOf(record.sessionId) === root)
  }
}

function chatConversations(records: readonly AgentSessionRecord[]): DeletedChatConversation[] {
  const conversations = new Map<string, DeletedChatConversation>()
  for (const { provider, providerHandleChain } of records) {
    const history = structuredAgentRuntimeMetadata(provider)?.sessionHistory
    for (const link of providerHandleChain) {
      const providerSessionId = history ? history.rowSessionId(link) : link.handle.nativeId
      conversations.set(`${provider}\0${providerSessionId}`, { provider, providerSessionId })
    }
  }
  return [...conversations.values()]
}

const ownsOpenDispatch = (host: Host, records: readonly AgentSessionRecord[]): boolean =>
  records.some((record) => host.deps.hasOpenDispatch?.(record) === true)

const codexRootThreadIds = (record: AgentSessionRecord): string[] => [
  ...new Set(
    record.providerHandleChain.map((link) => link.handle.nativeId).filter((id) => id.length > 0)
  )
]

function inLanes<T>(host: Host, sessionIds: readonly string[], work: () => Promise<T>): Promise<T> {
  const [first, ...rest] = [...sessionIds].sort()
  return first === undefined ? work() : host.serialize(first, () => inLanes(host, rest, work))
}

function dropQueuedFollowUpsForDelete(
  host: Host,
  sessionId: string,
  options?: DeleteOrcaChatOptions
): Promise<boolean> {
  return host.serialize(sessionId, async () => {
    if (isFencedOut(host, options)) {
      return false
    }
    if (!host.hasSession(sessionId)) {
      return true
    }
    const { journal } = await host.conversation(sessionId)
    if (isFencedOut(host, options)) {
      return false
    }
    await holdClosedStructuredAgentSessionSends(host.deps, sessionId, journal, { mark: 'always' })
    const queued = isFencedOut(host, options) ? null : await unsettledQueuedMessages(journal)
    if (queued === null || isFencedOut(host, options)) {
      return false
    }
    if (queued.length > 0) {
      await journal.queuedMessages.withdraw(
        queued.map((row) => row.messageId),
        undefined,
        true
      )
    }
    return !isFencedOut(host, options)
  })
}

async function stopKeptCodexRunForDelete(
  host: Host,
  record: AgentSessionRecord,
  options?: DeleteOrcaChatOptions
): Promise<boolean> {
  if (record.provider !== 'codex') {
    return true
  }
  const current = host.deps.store.getRecord(record.sessionId) ?? record
  const pooledRun = codexPooledRunFromRecord(current)
  if (pooledRun) {
    return (
      !isFencedOut(host, options) &&
      sharedCodexServerPool().stopKeptChat({
        sessionId: record.sessionId,
        run: pooledRun,
        rootThreadIds: codexRootThreadIds(current)
      })
    )
  }
  if (providerRelayPlacedRun(current) || keptProviderRelay(record.sessionId)) {
    return !isFencedOut(host, options) && stopListedDedicatedProviderRelay(record.sessionId)
  }
  return true
}

async function stopChatForDelete(
  runtime: OrcaRuntimeService,
  host: Host,
  records: readonly AgentSessionRecord[],
  options?: DeleteOrcaChatOptions
): Promise<boolean> {
  for (const { sessionId } of records) {
    if (
      isFencedOut(host, options) ||
      (host.hasSession(sessionId) &&
        !(await dropQueuedFollowUpsForDelete(host, sessionId, options)))
    ) {
      return false
    }
  }
  const hasFence =
    options?.expectedHost !== undefined ||
    options?.isDisposed !== undefined ||
    options?.isStillEligibleSync !== undefined
  for (const record of records) {
    const { sessionId } = record
    if (isFencedOut(host, options)) {
      return false
    }
    if (host.hasSession(sessionId) || host.isSessionTabVisible(sessionId)) {
      if (record.provider === 'codex') {
        const prepared = await host.serialize(sessionId, async () => {
          if (isFencedOut(host, options)) {
            return false
          }
          const rootThreadIds = codexRootThreadIds(host.deps.store.getRecord(sessionId) ?? record)
          await host.deps.adapter.prepareChatDelete?.(sessionId, rootThreadIds)
          return !isFencedOut(host, options)
        })
        if (!prepared || isFencedOut(host, options)) {
          return false
        }
      }
      const closed = await closeStructuredAgentSessionChild(sessionId, {
        runtime,
        expectedHost: host,
        ...(hasFence ? { admitClose: () => !isFencedOut(host, options) } : {})
      })
      if (!closed.stopped) {
        console.warn('[chat-delete] could not stop the chat', closed.reason)
        return false
      }
    }
    if (isFencedOut(host, options) || !(await stopKeptCodexRunForDelete(host, record, options))) {
      return false
    }
  }
  return !isFencedOut(host, options)
}

function commitChatDeletion(
  host: Host,
  chatId: string,
  records: readonly AgentSessionRecord[],
  options?: DeleteOrcaChatOptions
): Promise<Commit> {
  const sessionIds = records.map((record) => record.sessionId)
  return inLanes(host, sessionIds, async (): Promise<Commit> => {
    if (isFencedOut(host, options)) {
      return 'refused'
    }
    if (sessionIds.some(host.hasSession)) {
      return 'reopened'
    }
    if (!(await admitDeleteStep(host, options)) || isFencedOut(host, options)) {
      return 'refused'
    }
    if (sessionIds.some(host.hasSession)) {
      return 'reopened'
    }
    const current = sessionIds.flatMap((id) => host.deps.store.getRecord(id) ?? [])
    if (ownsOpenDispatch(host, current)) {
      return 'worker'
    }
    const forgotten = await host.deps.store
      .forgetChat({ chatId, sessionIds, conversations: chatConversations(current) })
      .catch((error: unknown) => {
        console.warn('[chat-delete] the chat store refused the delete', error)
        return false
      })
    if (!forgotten) {
      return 'refused'
    }
    host.mutations.removeStatus(
      records.map(({ sessionId, provider }) => ({ sessionId, agent: provider }))
    )
    return 'forgotten'
  })
}

/** Deletes the chat `sessionId` belongs to, stopping it first when it runs. */
export async function deleteOrcaChat(
  runtime: OrcaRuntimeService,
  sessionId: string,
  options?: DeleteOrcaChatOptions
): Promise<OrcaChatDeleteResult> {
  const unavailable: OrcaChatDeleteResult = { outcome: 'refused', reason: 'unavailable' }
  if (isFencedBeforeHost(options)) {
    return unavailable
  }
  if (options?.expectedHost === undefined) {
    await runtime.ensureStructuredAgentSessionHost()
  }
  const host = getStructuredAgentSessionHost()
  if (!host || isFencedOut(host, options)) {
    return unavailable
  }
  const chat = chatLineage(host, sessionId)
  if (!chat) {
    return { outcome: 'refused', reason: 'not-found' }
  }
  if (chat.records.some((record) => isBotGroupMemberSession(record.sessionId))) {
    return { outcome: 'refused', reason: 'group' }
  }
  const bot = botOfSession(runtime.bots, chat.root)
  if (chat.records.some((record) => record.sessionId === bot?.chatSessionId)) {
    return { outcome: 'refused', reason: 'home' }
  }
  if (ownsOpenDispatch(host, chat.records)) {
    return { outcome: 'refused', reason: 'workers' }
  }
  let committed: Commit = 'reopened'
  for (let attempt = 0; attempt < STOP_ATTEMPTS && committed === 'reopened'; attempt++) {
    if (
      !(await admitDeleteStep(host, options)) ||
      !(await stopChatForDelete(runtime, host, chat.records, options)) ||
      isFencedOut(host, options)
    ) {
      return unavailable
    }
    committed = await commitChatDeletion(host, chat.root, chat.records, options)
  }
  if (committed !== 'forgotten') {
    return { outcome: 'refused', reason: committed === 'worker' ? 'workers' : 'unavailable' }
  }
  withdrawClientAsksOf(
    runtime,
    chat.records.map((record) => `${ORCA_SESSION_ADDRESS_PREFIX}${record.sessionId}`)
  )
  for (const record of chat.records) {
    retireChatRuns(runtime, record.sessionId)
    dropListedProviderRelay(record.sessionId)
  }
  if (bot) {
    for (const record of chat.records) {
      await dropUnreadBotRequests(runtime, bot.id, 'chat-deleted', record.sessionId)
    }
  }
  return { outcome: 'deleted' }
}
