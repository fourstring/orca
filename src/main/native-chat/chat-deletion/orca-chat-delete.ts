// The user's Delete chat: stop the chat, then one locked store commit forgets every session of its
// /clear lineage and writes its tombstone. From then on nothing opens, sends to, lists or adopts it;
// its journal rows page out in the background. Workers it started, memory, items, connector threads
// and the agent's own transcript stay.
import type { AgentSessionRecord } from '../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionForgetPurposePolicy } from '../../runtime/agent-session/records/agent-session-record-forget'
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
  stopListedDedicatedProviderRelay,
  type KeptProviderRelay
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
  /** Refuse any `/clear` lineage expansion beyond the single proven session (used by orphan deletion). */
  singleSessionOnly?: boolean
  purposePolicy?: AgentSessionForgetPurposePolicy
}

const isFencedBeforeHost = (options?: DeleteOrcaChatOptions): boolean =>
  options?.isDisposed?.() === true ||
  options?.isStillEligibleSync?.() === false ||
  (options?.expectedHost !== undefined && getStructuredAgentSessionHost() !== options.expectedHost)

const sameKeptRelay = (a?: KeptProviderRelay, b?: KeptProviderRelay): boolean =>
  a === b || (Boolean(a && b) && a!.info.relayId === b!.info.relayId && a!.channel === b!.channel)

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

const clearReplacementId = ({ conversationCommand: cmd }: AgentSessionRecord): string | null =>
  cmd?.command === 'clear' && cmd.phase === 'committed' ? (cmd.replacementSessionId ?? null) : null

const isSingleSessionLineage = (host: Host, id: string, chat: ReturnType<typeof chatLineage>) =>
  chat !== null &&
  chat.root === id &&
  chat.records.length === 1 &&
  chat.records[0]?.sessionId === id &&
  clearReplacementId(chat.records[0]) === null &&
  (host.deps.store.listClearedFrom?.(id).length ?? 0) === 0 &&
  host.deps.store.hasUnparseableClearPredecessors?.() !== true &&
  !host.deps.store.listRecords().some((record) => clearReplacementId(record) === id)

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

const codexRootThreadIds = (record: AgentSessionRecord): string[] => [
  ...new Set(record.providerHandleChain.map((link) => link.handle.nativeId).filter(Boolean))
]

const inLanes = <T>(host: Host, ids: readonly string[], work: () => Promise<T>): Promise<T> => {
  const [first, ...rest] = [...ids].sort()
  return first === undefined ? work() : host.serialize(first, () => inLanes(host, rest, work))
}

const dropQueuedFollowUps = (host: Host, id: string, fenced: () => boolean): Promise<boolean> =>
  host.serialize(id, async () => {
    if (fenced() || !host.hasSession(id)) {
      return !fenced()
    }
    const { journal } = await host.conversation(id)
    if (!fenced()) {
      await holdClosedStructuredAgentSessionSends(host.deps, id, journal, { mark: 'always' })
    }
    const queued = fenced() ? null : await unsettledQueuedMessages(journal)
    if (queued && queued.length > 0 && !fenced()) {
      await journal.queuedMessages.withdraw(
        queued.map((row) => row.messageId),
        undefined,
        true
      )
    }
    return queued !== null && !fenced()
  })

async function stopKeptCodexRun(host: Host, record: AgentSessionRecord, fenced: () => boolean) {
  if (record.provider !== 'codex') {
    return true
  }
  const current = host.deps.store.getRecord(record.sessionId) ?? record
  const pooledRun = codexPooledRunFromRecord(current)
  if (pooledRun) {
    return (
      !fenced() &&
      sharedCodexServerPool().stopKeptChat({
        sessionId: record.sessionId,
        run: pooledRun,
        rootThreadIds: codexRootThreadIds(current)
      })
    )
  }
  return providerRelayPlacedRun(current) || keptProviderRelay(record.sessionId)
    ? !fenced() && stopListedDedicatedProviderRelay(record.sessionId)
    : true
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
  const fenced = () => !host || isFencedBeforeHost(options) || host.deps.store.readOnly
  if (!host || fenced()) {
    return unavailable
  }
  const postCommitCurrent = () =>
    options?.isDisposed?.() !== true &&
    getStructuredAgentSessionHost() === host &&
    (options?.expectedHost === undefined || options.expectedHost === host)
  const admitStep = async () => {
    try {
      return !fenced() && (options?.admitDelete ? await options.admitDelete() : true) && !fenced()
    } catch {
      return false
    }
  }
  const hasOpenDispatch = (recs: readonly AgentSessionRecord[]) =>
    recs.some((record) => host.deps.hasOpenDispatch?.(record) === true)
  const chat = chatLineage(host, sessionId)
  if (!chat) {
    return { outcome: 'refused', reason: 'not-found' }
  }
  const allowsLineage = (lineage: ReturnType<typeof chatLineage>) =>
    options?.singleSessionOnly !== true || isSingleSessionLineage(host, sessionId, lineage)
  if (!allowsLineage(chat)) {
    return unavailable
  }
  const bot = botOfSession(runtime.bots, chat.root)
  const earlyRefusal = chat.records.some((r) => isBotGroupMemberSession(r.sessionId))
    ? 'group'
    : chat.records.some((r) => r.sessionId === bot?.chatSessionId)
      ? 'home'
      : hasOpenDispatch(chat.records)
        ? 'workers'
        : null
  if (earlyRefusal) {
    return { outcome: 'refused', reason: earlyRefusal }
  }

  const hasFence = Boolean(
    options?.expectedHost || options?.isDisposed || options?.isStillEligibleSync
  )
  const stopChat = async () => {
    for (const { sessionId: id } of chat.records) {
      if (fenced() || (host.hasSession(id) && !(await dropQueuedFollowUps(host, id, fenced)))) {
        return false
      }
    }
    for (const record of chat.records) {
      const { sessionId: id } = record
      if (fenced()) {
        return false
      }
      if (host.hasSession(id) || host.isSessionTabVisible(id)) {
        if (record.provider === 'codex') {
          const prepared = await host.serialize(id, async () => {
            if (!fenced()) {
              const ids = codexRootThreadIds(host.deps.store.getRecord(id) ?? record)
              await host.deps.adapter.prepareChatDelete?.(id, ids)
            }
            return !fenced()
          })
          if (!prepared || fenced()) {
            return false
          }
        }
        const closed = await closeStructuredAgentSessionChild(id, {
          runtime,
          expectedHost: host,
          ...(hasFence ? { admitClose: () => !fenced() } : {})
        })
        if (!closed.stopped) {
          console.warn('[chat-delete] could not stop the chat', closed.reason)
          return false
        }
      }
      if (fenced() || !(await stopKeptCodexRun(host, record, fenced))) {
        return false
      }
    }
    return !fenced()
  }

  const sessionIds = chat.records.map((record) => record.sessionId)
  let capturedRelays = new Map<string, KeptProviderRelay | undefined>()
  const commit = (): Promise<Commit> =>
    inLanes(host, sessionIds, async (): Promise<Commit> => {
      if (fenced() || sessionIds.some(host.hasSession)) {
        return fenced() ? 'refused' : 'reopened'
      }
      if (!(await admitStep()) || fenced() || !allowsLineage(chatLineage(host, chat.root))) {
        return 'refused'
      }
      if (sessionIds.some(host.hasSession)) {
        return 'reopened'
      }
      const current = sessionIds.flatMap((id) => host.deps.store.getRecord(id) ?? [])
      if (hasOpenDispatch(current)) {
        return 'worker'
      }
      capturedRelays = new Map(sessionIds.map((id) => [id, keptProviderRelay(id)]))
      const forgotten = await host.deps.store
        .forgetChat(
          {
            chatId: chat.root,
            sessionIds,
            conversations: chatConversations(current),
            purposePolicy: options?.purposePolicy,
            singleSessionOnly: options?.singleSessionOnly
          },
          async () =>
            !fenced() &&
            !sessionIds.some(host.hasSession) &&
            !hasOpenDispatch(sessionIds.flatMap((id) => host.deps.store.getRecord(id) ?? [])) &&
            (await admitStep()) &&
            !fenced() &&
            !sessionIds.some(host.hasSession) &&
            allowsLineage(chatLineage(host, chat.root))
        )
        .catch((error: unknown) => {
          console.warn('[chat-delete] the chat store refused the delete', error)
          return false
        })
      if (!forgotten) {
        return 'refused'
      }
      if (postCommitCurrent()) {
        host.mutations.removeStatus(
          chat.records.map(({ sessionId: id, provider: agent }) => ({ sessionId: id, agent }))
        )
      }
      return 'forgotten'
    })

  let committed: Commit = 'reopened'
  for (let attempt = 0; attempt < STOP_ATTEMPTS && committed === 'reopened'; attempt++) {
    const allowed = attempt === 0 || allowsLineage(chatLineage(host, sessionId))
    if (!allowed || !(await admitStep()) || !(await stopChat()) || fenced()) {
      return unavailable
    }
    committed = await commit()
  }
  if (committed !== 'forgotten') {
    return { outcome: 'refused', reason: committed === 'worker' ? 'workers' : 'unavailable' }
  }
  if (postCommitCurrent()) {
    withdrawClientAsksOf(
      runtime,
      sessionIds.map((id) => `${ORCA_SESSION_ADDRESS_PREFIX}${id}`)
    )
    for (const id of sessionIds) {
      if (!postCommitCurrent()) {
        return { outcome: 'deleted' }
      }
      retireChatRuns(runtime, id)
      if (sameKeptRelay(keptProviderRelay(id), capturedRelays.get(id))) {
        dropListedProviderRelay(id)
      }
      if (bot) {
        await dropUnreadBotRequests(runtime, bot.id, 'chat-deleted', id)
      }
    }
  }
  return { outcome: 'deleted' }
}
