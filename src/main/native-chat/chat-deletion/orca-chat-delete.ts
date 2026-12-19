// The user's Delete chat: stop the chat, then one locked store commit forgets every session of its
// /clear lineage and writes its tombstone. From then on nothing opens, sends to, lists or adopts it;
// its journal rows page out in the background. Workers it started, memory, items, connector threads
// and the agent's own transcript stay.
import { dropMcpAppModelContext } from '../mcp-apps/mcp-app-model-context'
import type { AgentSessionRecord } from '../../../shared/agent-session/lifecycle/agent-session-record'
import type { AgentSessionChatForgetGuards } from '../../runtime/agent-session/records/agent-session-record-forget'
import { isOrcaSessionId } from '../../../shared/agent-session/identity/orca-session-address'
import { isBotGroupMemberSession } from '../../../shared/bots/bot-group'
import type { OrcaChatDeleteResult } from '../../../shared/agent-session/chat-deletion/orca-chat-delete'
import { createCanonicalOrcaSessionResolver } from '../../runtime/orchestration/addressing/session-lineage/canonical-orca-session-id'
import { readAgentSessionRecordStore } from '../../runtime/orchestration/addressing/session-lineage/structured-session-lineage'
import { dropUnreadBotRequests } from '../../runtime/rpc/methods/orchestration/messaging/bot-request-outcome'
import { closeStructuredAgentSessionChild } from '../../runtime/agent-session/lifecycle/structured-agent-session-close'
import { structuredAgentRuntimeMetadata } from '../../runtime/agent-session/installation/structured-agent-runtime-metadata'
import { botOfSession } from '../../bots/bot-session-tabs'
import { handOverBotChatToHome } from '../../bots/bot-side-chat-handover'
import { withoutBotHome } from '../../../shared/bots/bot-home-of'
import type { OrcaRuntimeService } from '../../runtime/orca-runtime'
import type { DeletedChatConversation } from './deleted-chats'
import { getStructuredAgentSessionHost } from '../agent-session-wire/host/structured-agent-session-registry'
import { forgetHostChatFiles } from '../chat-files/chat-file-cleanup'
import { holdClosedStructuredAgentSessionSends } from '../agent-session-wire/delivery/structured-agent-session-queued-pause'
import { unsettledQueuedMessages } from '../agent-session-wire/delivery/structured-agent-session-queued-stop'
import { withdrawClientAsksOf } from '../../runtime/orchestration/federation/client-asks/client-ask-queue'
import { ORCA_SESSION_ADDRESS_PREFIX } from '../../../shared/agent-session/identity/orca-session-address-prefix'
import { retireChatRuns } from '../../runtime/orchestration/db/runs/retired-coordinator-runs'
import { codexPooledRunFromRecord } from '../../codex/app-server/shared-servers/codex-shared-server-kept-runs'
import * as relays from '../../provider-relay/app-provider-relays'
import { providerRelayPlacedRun } from '../../provider-relay/provider-relay-placed-records'

type Host = NonNullable<ReturnType<typeof getStructuredAgentSessionHost>>
type Lineage = ReturnType<typeof chatLineage>
type Commit = 'forgotten' | 'reopened' | 'refused' | 'worker'
const DELETED: OrcaChatDeleteResult = { outcome: 'deleted' }
const UNAVAILABLE: OrcaChatDeleteResult = { outcome: 'refused', reason: 'unavailable' }

export type DeleteOrcaChatOptions = AgentSessionChatForgetGuards & {
  expectedHost?: object
  isDisposed?: () => boolean
  admitDelete?: () => boolean | Promise<boolean>
  isStillEligibleSync?: () => boolean
}

const warnFalse = (msg: string, detail?: unknown): false => {
  console.warn(msg, detail)
  return false
}

const isFencedBeforeHost = (options?: DeleteOrcaChatOptions): boolean =>
  options?.isDisposed?.() === true ||
  options?.isStillEligibleSync?.() === false ||
  (options?.expectedHost !== undefined && getStructuredAgentSessionHost() !== options.expectedHost)

const sameKeptRelay = (a?: relays.KeptProviderRelay, b?: relays.KeptProviderRelay): boolean =>
  a === b || (Boolean(a && b) && a!.info.relayId === b!.info.relayId && a!.channel === b!.channel)

function chatLineage(host: Host, sessionId: string) {
  const { store } = host.deps
  if (!store.getRecord(sessionId)) {
    return null
  }
  const resolve = createCanonicalOrcaSessionResolver(readAgentSessionRecordStore())
  const rootOf = (id: string) => (isOrcaSessionId(id) ? resolve(id) : id)
  const root = rootOf(sessionId)
  return { root, records: store.listRecords().filter((r) => rootOf(r.sessionId) === root) }
}

const clearReplacementId = ({ conversationCommand: cmd }: AgentSessionRecord): string | null =>
  cmd?.command === 'clear' && cmd.phase === 'committed' ? (cmd.replacementSessionId ?? null) : null

const isSingleSessionLineage = ({ deps: { store } }: Host, id: string, chat: Lineage) =>
  chat?.root === id &&
  chat.records.length === 1 &&
  chat.records[0]?.sessionId === id &&
  clearReplacementId(chat.records[0]) === null &&
  (store.listClearedFrom?.(id).length ?? 0) === 0 &&
  store.hasUnparseableClearPredecessors?.() !== true &&
  !store.listRecords().some((record) => clearReplacementId(record) === id)

function chatConversations(records: readonly AgentSessionRecord[]): DeletedChatConversation[] {
  const out = new Map<string, DeletedChatConversation>()
  for (const { provider, providerHandleChain } of records) {
    const history = structuredAgentRuntimeMetadata(provider)?.sessionHistory
    for (const link of providerHandleChain) {
      const providerSessionId = history ? history.rowSessionId(link) : link.handle.nativeId
      out.set(`${provider}\0${providerSessionId}`, { provider, providerSessionId })
    }
  }
  return [...out.values()]
}

const codexRootThreadIds = (r: AgentSessionRecord): string[] => [
  ...new Set(r.providerHandleChain.map((l) => l.handle.nativeId).filter(Boolean))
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
    await (fenced()
      ? undefined
      : holdClosedStructuredAgentSessionSends(host.deps, id, journal, { mark: 'always' }))
    const queued = fenced() ? null : await unsettledQueuedMessages(journal)
    const ids = queued?.map((r) => r.messageId)
    await (ids?.length && !fenced()
      ? journal.queuedMessages.withdraw(ids, undefined, true)
      : undefined)
    return queued !== null && !fenced()
  })

async function stopKeptCodexRun(host: Host, record: AgentSessionRecord, fenced: () => boolean) {
  const id = record.sessionId
  const current = record.provider === 'codex' ? (host.deps.store.getRecord(id) ?? record) : null
  const run = current && codexPooledRunFromRecord(current)
  if (run) {
    const pool = fenced()
      ? null
      : await import('../../codex/app-server/shared-servers/codex-shared-server-pool')
    const args = { sessionId: id, run, rootThreadIds: codexRootThreadIds(current) }
    return (
      (!fenced() && Boolean(pool && (await pool.sharedCodexServerPool().stopKeptChat(args)))) ||
      (!fenced() && warnFalse('[chat-delete] could not stop kept Codex chat on shared server', id))
    )
  }
  if (!current || (!providerRelayPlacedRun(current) && !relays.keptProviderRelay(id))) {
    return true
  }
  return (
    (!fenced() && (await relays.stopListedDedicatedProviderRelay(id))) ||
    (!fenced() && warnFalse('[chat-delete] could not stop kept dedicated Codex chat', id))
  )
}

/** Deletes the chat `sessionId` belongs to, stopping it first when it runs. */
export async function deleteOrcaChat(
  runtime: OrcaRuntimeService,
  sessionId: string,
  options?: DeleteOrcaChatOptions
): Promise<OrcaChatDeleteResult> {
  if (!isFencedBeforeHost(options) && options?.expectedHost === undefined) {
    await runtime.ensureStructuredAgentSessionHost()
  }
  const host = getStructuredAgentSessionHost()
  if (!host || isFencedBeforeHost(options) || host.deps.store.readOnly) {
    return UNAVAILABLE
  }
  const fenced = () => isFencedBeforeHost(options) || host.deps.store.readOnly
  const postCommitCurrent = () =>
    options?.isDisposed?.() !== true && getStructuredAgentSessionHost() === host
  const runAdmit = () => Promise.resolve().then(() => options?.admitDelete?.() ?? true)
  const admitStep = async () => !fenced() && (await runAdmit().catch(() => false)) && !fenced()
  const hasOpenDispatch = (recs: readonly AgentSessionRecord[]) =>
    recs.some((record) => host.deps.hasOpenDispatch?.(record) === true)
  const { inlineChatGuard, orphanGuard, purposePolicy, singleSessionOnly } = options ?? {}
  const chat = chatLineage(host, sessionId)
  const allowsLineage = (lineage: Lineage) =>
    singleSessionOnly !== true || isSingleSessionLineage(host, sessionId, lineage)
  const bot = chat ? botOfSession(runtime.bots, chat.root) : undefined
  const earlyRefusal = !chat
    ? 'not-found'
    : !allowsLineage(chat)
      ? 'unavailable'
      : chat.records.some((r) => isBotGroupMemberSession(r.sessionId))
        ? 'group'
        : chat.records.some((r) => r.sessionId === bot?.chatSessionId)
          ? 'home'
          : hasOpenDispatch(chat.records)
            ? 'workers'
            : null
  if (!chat || earlyRefusal) {
    return { outcome: 'refused', reason: earlyRefusal ?? 'not-found' }
  }
  const chatTitle = chat.records.findLast((r) => r.conversationName)?.conversationName ?? null
  const hasFence = options?.expectedHost || options?.isDisposed || options?.isStillEligibleSync
  const closeOpts = {
    runtime,
    chatGone: true as const,
    skipBotHandover: true,
    closesHeldTab: true as const,
    expectedHost: host,
    admitClose: hasFence ? () => !fenced() : undefined
  }
  const stopChat = async () => {
    for (const { sessionId: id } of chat.records) {
      if (fenced() || (host.hasSession(id) && !(await dropQueuedFollowUps(host, id, fenced)))) {
        return false
      }
    }
    for (const record of chat.records) {
      const { sessionId: id } = record
      if (
        !fenced() &&
        (host.hasSession(id) ||
          host.isSessionTabVisible(id) ||
          (runtime.chatTabPeople?.(id).length ?? 0) > 1)
      ) {
        const prepared =
          record.provider !== 'codex' ||
          (await host.serialize(id, async () => {
            const ids = codexRootThreadIds(host.deps.store.getRecord(id) ?? record)
            await (fenced() ? undefined : host.deps.adapter.prepareChatDelete?.(id, ids))
            return !fenced()
          }))
        if (!prepared || fenced()) {
          return false
        }
        const closed = await closeStructuredAgentSessionChild(id, closeOpts)
        if (!closed.stopped) {
          return warnFalse('[chat-delete] could not stop the chat', closed.reason)
        }
      }
      if (fenced() || !(await stopKeptCodexRun(host, record, fenced))) {
        return false
      }
    }
    return !fenced()
  }

  const sessionIds = chat.records.map((record) => record.sessionId)
  const guards = { inlineChatGuard, orphanGuard, purposePolicy, singleSessionOnly }
  const live = () => sessionIds.some(host.hasSession)
  const ready = () => !fenced() && !live()
  const currentRecords = () => sessionIds.flatMap((id) => host.deps.store.getRecord(id) ?? [])
  let capturedRelays = new Map<string, relays.KeptProviderRelay | undefined>()
  const commit = (): Promise<Commit> =>
    inLanes(host, sessionIds, async (): Promise<Commit> => {
      if (!ready()) {
        return fenced() ? 'refused' : 'reopened'
      }
      if (!(await admitStep()) || fenced() || !allowsLineage(chatLineage(host, chat.root))) {
        return 'refused'
      }
      const current = live() ? null : currentRecords()
      if (!current || hasOpenDispatch(current)) {
        return current ? 'worker' : 'reopened'
      }
      capturedRelays = new Map(sessionIds.map((id) => [id, relays.keptProviderRelay(id)]))
      const admit = async () =>
        ready() &&
        !hasOpenDispatch(currentRecords()) &&
        (await admitStep()) &&
        ready() &&
        allowsLineage(chatLineage(host, chat.root))
      const conversations = chatConversations(current)
      const forgotten = await host.deps.store
        .forgetChat({ chatId: chat.root, sessionIds, conversations, ...guards }, admit)
        .catch((e: unknown) => warnFalse('[chat-delete] the chat store refused the delete', e))
      if (forgotten && postCommitCurrent()) {
        const statuses = chat.records.map((r) => ({ sessionId: r.sessionId, agent: r.provider }))
        host.mutations.removeStatus(statuses)
      }
      return forgotten ? 'forgotten' : 'refused'
    })

  // A send that reopens the chat between its stop and the commit is stopped again, up to 3 times.
  let committed: Commit = 'reopened'
  for (let attempt = 0; attempt < 3 && committed === 'reopened'; attempt++) {
    const allowed = attempt === 0 || allowsLineage(chatLineage(host, sessionId))
    if (!allowed || !(await admitStep()) || !(await stopChat()) || fenced()) {
      return UNAVAILABLE
    }
    committed = await commit()
  }
  if (committed !== 'forgotten') {
    return { outcome: 'refused', reason: committed === 'worker' ? 'workers' : 'unavailable' }
  }
  if (!postCommitCurrent()) {
    return DELETED
  }
  let db: ReturnType<OrcaRuntimeService['getExistingOrchestrationDb']> | undefined
  const getExistingOrchestrationDb = () =>
    db === undefined ? (db = runtime.getExistingOrchestrationDb?.() ?? null) : db
  const cleanup = { getExistingOrchestrationDb }
  const askers = sessionIds.map((id) => `${ORCA_SESSION_ADDRESS_PREFIX}${id}`)
  withdrawClientAsksOf(cleanup, askers)
  if (bot) {
    const deleted = new Set(sessionIds)
    if (withoutBotHome(bot, deleted).shares !== bot.shares) {
      await runtime.bots
        .update(bot.id, (saved) => withoutBotHome(saved, deleted))
        .catch((e: unknown) => console.warn('[chat-delete] could not forget a deleted Home', e))
    }
    if (postCommitCurrent()) {
      const currentBot = runtime.bots.list().find((entry) => entry.id === bot.id) ?? bot
      const handover = { sessionIds, chatId: chat.root, chatTitle, reason: 'deleted' as const }
      await handOverBotChatToHome(runtime, currentBot, handover)
      db = undefined
    }
  }
  if (!postCommitCurrent()) {
    return DELETED
  }
  for (const id of sessionIds) {
    retireChatRuns(cleanup, id)
    if (sameKeptRelay(relays.keptProviderRelay(id), capturedRelays.get(id))) {
      relays.dropListedProviderRelay(id)
    }
    dropMcpAppModelContext(id)
  }
  void Promise.resolve().then(async () => {
    for (const record of chat.records) {
      await (postCommitCurrent() ? forgetHostChatFiles(host, record).catch(() => {}) : undefined)
    }
  })
  for (const id of bot ? sessionIds : []) {
    if (!postCommitCurrent()) {
      return DELETED
    }
    await dropUnreadBotRequests(runtime, bot!.id, 'chat-deleted', id)
  }
  return DELETED
}
