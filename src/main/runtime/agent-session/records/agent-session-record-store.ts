import { recordHomeTitles, type TeammateHomeBots } from './agent-session-record-home-names'
import type * as usageLimitContinue from '../../../../shared/agent-session/lifecycle/stopping/agent-session-usage-limit-continue'
import * as lineage from './agent-session-record-lineage'
import type { createAgentSessionOwnerProof } from '../ownership/agent-session-owner-proof'
import { backfillAgentSessionPermissionModes } from '../ownership/agent-session-permission-backfill'
import { createAgentSessionConversationReceipts } from './agent-session-conversation-receipts'
import * as opLedger from '../../../../shared/agent-session/lifecycle/operations/agent-session-operation-ledger'
import * as opAdmission from '../ownership/agent-session-operation-admission'
import { isAgentSessionClaimKeyVerifiable } from '../ownership/agent-session-claim-key-retention'
import type { AgentSessionOwnerProbe } from '../../../../shared/agent-session/lifecycle/leases/agent-session-lease-adjudication'
import type * as recordTypes from '../../../../shared/agent-session/lifecycle/agent-session-record'
import * as wsAttention from './agent-session-workspace-attention'
import type { AgentSessionConversationKeys } from './agent-session-conversation-key-index'
import type { AgentSessionOptionsReplacement } from '../../../../shared/agent-session/options/protocol/agent-session-options-replacement'
import type { AtRestAgentSessionOptionsReplacement } from './agent-session-record-options'
import type { AgentSessionProcessIdentityCommit } from '../ownership/agent-session-lease-transitions'
import type * as acqFailure from '../ownership/agent-session-acquisition-failure-settlement'
import type { AgentSessionLeaseRenewal } from '../ownership/agent-session-lease-renewal'
import * as restartRecon from '../ownership/agent-session-restart-reconciliation'
import type { AgentSessionRecordCommand } from './agent-session-record-command'
import type { DeletedChat } from '../../../native-chat/chat-deletion/deleted-chats'
import { AgentSessionRecordForgets } from './agent-session-record-forgets'
import type * as reserveTypes from '../ownership/agent-session-reservation-admission'
import * as storeState from './agent-session-store-state'
import type { JournalSqlDatabase } from '../../../native-chat/agent-session-journal/database/journal-sql-database'
import type { JournalOperationReceipt } from '../../../native-chat/agent-session-journal/writing/journal-row-writer'
import { agentSessionOperationOutcomeReceipt } from './agent-session-operation-receipt'
import type { JournalFirstSubmittedPrompt } from '../../../native-chat/agent-session-journal/journal-domain-first-submitted-prompt'
import { hasUnreadableSessionTabsState } from './agent-session-records-changed'
import { AgentSessionStoreTransactions } from './agent-session-store-transactions'
import { createAgentSessionFoundingStore } from './agent-session-founding-store'
import type * as convName from './agent-session-record-conversation-name'
import { JournalSqlConnectorReplies } from '../../../native-chat/agent-session-journal/connector-replies/journal-sql-connector-replies'

/** Single-writer records/operation ledger in the host chat-journal database. */

export const AGENT_SESSION_LEASE_TTL_MS = 30_000,
  AGENT_SESSION_LEASE_RENEW_INTERVAL_MS = 10_000

type Rec = recordTypes.AgentSessionRecord
type Loc = recordTypes.AgentSessionExecutionLocation
type OpAdm = opAdmission.AgentSessionOperationAdmission
type OpMut = opAdmission.AgentSessionMutationOperationAdmission
type OpDec = opLedger.AgentSessionOperationDecision
type Cut = usageLimitContinue.UsageLimitContinueIdentity

export class AgentSessionRecordStore extends AgentSessionRecordForgets {
  readonly conversationReceipts: ReturnType<typeof createAgentSessionConversationReceipts>
  private readonly unreadableOpenHolds = new wsAttention.AgentSessionUnreadableOpenHoldIndex()

  private constructor(
    transactions: AgentSessionStoreTransactions,
    readonly hostId: string,
    journalDatabase: JournalSqlDatabase,
    deletedChats: readonly DeletedChat[],
    private readonly teammateHomeBots: TeammateHomeBots,
    loadedLocalFolderWorkspaceIds?: ReadonlySet<string>
  ) {
    super(transactions, journalDatabase, deletedChats, loadedLocalFolderWorkspaceIds)
    const founding = createAgentSessionFoundingStore(transactions)
    this.founding = {
      ...founding,
      prepare: (request) => {
        this.refuseDeletedSession(request.sessionId)
        return founding.prepare(request)
      }
    }
    this.conversationReceipts = createAgentSessionConversationReceipts(transactions)
  }

  /** Open chats with no tab (see `isSessionInBackground`): bot and worker chats. */
  listBackgroundSessionIds = (): string[] =>
    this.transactions.state.sessionTabs
      ?.backgroundSessionIds()
      .filter(this.isSessionInBackground) ?? []

  /** Structural readability does not depend on which agents this host can launch.
   *  `records` must come from this database's own load. */
  static open(args: {
    journalDatabase: JournalSqlDatabase
    records: storeState.LoadedAgentSessionStoreState
    hostId: string
    legacySessionTabIds: readonly string[]
    deletedChats?: readonly DeletedChat[]
    teammateHomeBots?: TeammateHomeBots
  }): AgentSessionRecordStore {
    const { clearPredecessors, localFolderWorkspaceIds, ...records } = args.records
    const transactions = new AgentSessionStoreTransactions(
      args.journalDatabase,
      records,
      args.hostId,
      args.legacySessionTabIds,
      new lineage.AgentSessionClearIndex(clearPredecessors)
    )
    const { hostId, journalDatabase, deletedChats = [], teammateHomeBots = () => [] } = args
    return new AgentSessionRecordStore(
      transactions,
      hostId,
      journalDatabase,
      deletedChats,
      teammateHomeBots,
      localFolderWorkspaceIds
    )
  }

  private get state(): storeState.AgentSessionStoreState {
    return this.transactions.state
  }

  /** Newer-build databases permit reads, never writes. */
  get readOnly(): boolean {
    return this.transactions.readOnly
  }

  backfillChatPermissionModes = (ranWithFullAccess: (provider: string) => boolean): Promise<void> =>
    backfillAgentSessionPermissionModes(this.transactions, ranWithFullAccess)

  // Reads hand out a teammate's Home titled (agent-session-record-home-names.ts); writes never see it.
  private readonly titles = recordHomeTitles(
    () => storeState.listAgentSessionConversations(this.state),
    () => this.transactions.lineageRevision(),
    () => this.teammateHomeBots()
  )
  getRecord = (id: string): Rec | null => this.titles.one(this.state.records.get(id) ?? null)
  getConversation = (id: string) =>
    this.titles.one(storeState.getAgentSessionConversation(this.state, id))
  listConversations = () => this.titles.all(storeState.listAgentSessionConversations(this.state))
  workspaceAttentionReads = (loc: Loc) =>
    wsAttention.readAgentSessionWorkspaceAttention(this.journalDatabase, this.inScope(loc), loc)
  private inScope = (loc: Loc) => this.transactions.keyIndexes.inScope(this.state, loc)
  conversationsKeyedBy = (keys: AgentSessionConversationKeys, key: string) =>
    this.titles.all(this.transactions.keyIndexes.conversations(this.state, keys, key))
  conversationIdsKeyedBy = (keys: AgentSessionConversationKeys, key: string): string[] =>
    this.transactions.keyIndexes.get(this.state, keys).sessionIds(key)
  senderIdentityRevision = (): number => this.transactions.senderIdentityRevision
  connectorReplies = () => new JournalSqlConnectorReplies(this.journalDatabase)
  listClearedFrom = (id: string): string[] => this.transactions.clearIndex.list(id)
  hasUnparseableClearPredecessors = (): boolean =>
    lineage.hasUnparseableClearPredecessorsState(this.state)
  latestClearedFrom = (id: string): string | null => this.transactions.clearIndex.latest(id)
  lineageRevision = (): object => this.transactions.lineageRevision()
  providerAliasOwner = (nativeId: string): string | null =>
    this.transactions.keyIndexes.providerAliasOwner(this.state, nativeId)
  selectWritableRecord = (id: string) =>
    this.state.unreadableRecords.has(id)
      ? { kind: 'unreadable' as const }
      : storeState.selectWritableAgentSessionRecord(this.state, id)
  requireWritableRecord = (id: string) =>
    storeState.requireWritableAgentSessionRecord(this.state, id)
  isSessionExplicitlyClosed = (id: string): boolean =>
    this.state.sessionTabs?.backgroundBackfilled === true &&
    !hasUnreadableSessionTabsState(this.state) &&
    !(this.isSessionTabVisible(id) || this.isSessionInBackground(id))
  listRecords = (): Rec[] => this.titles.all([...this.state.records.values()])
  hasUnreconciledLease = (): boolean => this.transactions.leaseHolders.hasUnreconciled()
  listLeaseHolders = (): Rec[] => this.transactions.leaseHolders.list(this.state)
  replacedRuntime = (id: string) => this.transactions.replacedRuntimes.get(id)
  listHeldSessionIds = (): string[] => [...new Set(storeState.heldAgentSessionIds(this.state))]
  holdsRecords = (): boolean => this.state.records.size > 0 || this.state.unreadableRecords.size > 0

  async firstSubmittedUserPrompt(
    id: string,
    sinceMs: number
  ): Promise<JournalFirstSubmittedPrompt> {
    const result = await this.journalDatabase.readers.point({
      sessionId: id,
      operation: { kind: 'first-submitted-prompt', sinceMs }
    })
    if (result.kind !== 'first-submitted-prompt') {
      throw new Error(`journal reader answered ${result.kind} for first-submitted-prompt`)
    }
    return result.first
  }

  listWorkspaceSessions = (loc: Loc) => {
    const listed = storeState.listAgentSessionWorkspaceSessions(this.state, this.inScope(loc), loc)
    return wsAttention.hasUnscopedOpenHold(this.state) ? { ...listed, hasUnreadable: true } : listed
  }

  updateRecord = <C extends AgentSessionRecordCommand>(
    id: string,
    command: C,
    check?: () => void
  ) => this.commitRecordCommand(id, command, check)
  setConversationName = (id: string, name: string | null) =>
    this.updateRecord(id, { kind: 'name', name, now: Date.now() })
  setUserConversationName: convName.SetAgentSessionStoreUserName = (id, name, write, expectation) =>
    this.updateRecord(id, { kind: 'user-name', name, write, now: Date.now(), expectation })
  compareAndSetConversationName: convName.CompareAndSetConversationName = (id, ...rest) =>
    this.titles.isHome(id) ? Promise.resolve(null) : this.nameIfCurrent(id, ...rest)
  private nameIfCurrent: convName.CompareAndSetConversationName = (
    id,
    name,
    expected,
    contextId = null
  ) =>
    this.updateRecord(id, { kind: 'name-if-current', name, expected, contextId, now: Date.now() })
  pinLaunchDirectory = (id: string, launchDirectory: string): Promise<Rec> =>
    this.updateRecord(id, { kind: 'launch-directory', launchDirectory, now: Date.now() })
  isSessionUnreadable = (id: string): boolean => this.state.unreadableRecords.has(id)
  hasUnreadableOpenHoldForWorkspace = (
    query: wsAttention.UnreadableOpenHoldQuery,
    workspaceKeyOf: wsAttention.UnreadableWorkspaceKeyFn
  ): boolean => this.unreadableOpenHolds.hasHold(this.state, query, workspaceKeyOf)
  listOperationRows = (): opLedger.AgentSessionOperationRow[] => [...this.state.operations.values()]
  getOperationRow = (callerKey: string, opId: string): opLedger.AgentSessionOperationRow | null =>
    this.state.operations.get(opLedger.agentSessionOperationKey(callerKey, opId)) ?? null
  isClaimKeyVerifiable = (keyId: string, now: number): boolean =>
    isAgentSessionClaimKeyVerifiable(this.state, keyId, now)

  reserveOwner = async (
    request: reserveTypes.AgentSessionReserveRequest,
    check?: () => void
  ): Promise<reserveTypes.AgentSessionReserveResult> => {
    this.refuseDeletedSession(request.sessionId)
    const spawnToken =
      typeof request.spawnToken === 'function' ? request.spawnToken() : request.spawnToken
    return this.commitStoreCommand(
      {
        kind: 'reserve',
        request: { ...request, spawnToken },
        leaseTtlMs: AGENT_SESSION_LEASE_TTL_MS,
        legacyTabIds: this.transactions.legacySessionTabIds
      },
      check
    )
  }

  readonly founding: ReturnType<typeof createAgentSessionFoundingStore>
  commitProcessIdentity = (args: AgentSessionProcessIdentityCommit): Promise<Rec> =>
    this.updateRecord(args.sessionId, { kind: 'process', args })
  proveOwner = (args: Parameters<ReturnType<typeof createAgentSessionOwnerProof>>[0]) =>
    this.updateRecord(args.sessionId, {
      kind: 'prove',
      args,
      leaseTtlMs: AGENT_SESSION_LEASE_TTL_MS
    })
  settleFailedAcquisition = (args: acqFailure.AgentSessionFailedAcquisitionSettlement) =>
    this.commitStoreCommand({ kind: 'failed-acquisition', args, attached: false })
  settleFailedPostAcquisitionAttachment = (
    args: acqFailure.AgentSessionFailedPostAcquisitionAttachmentSettlement
  ) => this.commitStoreCommand({ kind: 'failed-acquisition', args, attached: true })
  renewLease = (args: AgentSessionLeaseRenewal): Promise<Rec> =>
    this.renewLeases([args]).then(([renewed]) => renewed)
  renewLeases = (renewals: readonly AgentSessionLeaseRenewal[]): Promise<Rec[]> =>
    this.commitStoreCommand({ kind: 'renew', renewals, leaseTtlMs: AGENT_SESSION_LEASE_TTL_MS })
  evictProvenDeadOwner = (args: {
    sessionId: string
    expectedFence: number
    probe: AgentSessionOwnerProbe
    now: number
  }): Promise<Rec> => this.updateRecord(args.sessionId, { kind: 'evict', args })
  cancelUsageLimitContinue = (id: string, cut: Cut) =>
    this.updateRecord(id, { kind: 'cancel-continue', cut })
  clearUsageLimitContinueCancel = (id: string, cut: Cut) =>
    this.updateRecord(id, { kind: 'clear-cancel-continue', cut })
  skipAsyncQuestions = (id: string, itemId: string) =>
    this.updateRecord(id, { kind: 'skip-async-questions', itemId })

  async reconcileOnRestart(args: restartRecon.AgentSessionRestartProbeArgs) {
    const probes = await restartRecon.collectAgentSessionRestartProbes(this, args)
    return this.commitStoreCommand({ kind: 'restart', probes, now: args.now })
  }

  admitOperation = (args: OpAdm): Promise<OpDec> => this.commitStoreCommand({ kind: 'admit', args })
  admitGlobalOperation = (args: OpAdm): Promise<OpDec> =>
    this.commitStoreCommand({ kind: 'global-admit', args })
  admitMutationOperation = (args: OpMut) =>
    this.commitStoreCommand({ kind: 'admit-mutation', args })
  evaluateMutationOperation = (args: OpMut) =>
    opAdmission.evaluateAgentSessionMutationOperation(this.state, args)
  claimOperation = (args: Parameters<typeof opAdmission.claimAgentSessionOperationInto>[1]) =>
    this.commitStoreCommand({ kind: 'claim', args })
  admitAndClaimOperation = (
    args: Parameters<typeof opAdmission.admitAndClaimAgentSessionOperationInto>[1]
  ) => this.commitStoreCommand({ kind: 'admit-launch', args })
  recordOperationOutcome = (
    args: Parameters<typeof opAdmission.settleAgentSessionOperationInto>[1]
  ) =>
    this.transactions.commitReceipt(
      this.transactions.mutationReceipt({ kind: 'operation', operation: args })
    )
  operationOutcomeReceipt = (args: Parameters<typeof agentSessionOperationOutcomeReceipt>[1]) =>
    agentSessionOperationOutcomeReceipt(this.transactions, args)
  usageLimitContinueCancelReceipt = (id: string, cut: Cut): JournalOperationReceipt | undefined =>
    this.transactions.mutationReceipt({ kind: 'cancel-continue', sessionId: id, cut })
  submissionReceipt = (id: string) =>
    this.transactions.mutationReceipt({ kind: 'submission-wake', sessionId: id }, id)
  onAcceptedSend = (listener: (sessionId: string) => void): (() => void) => {
    this.transactions.acceptedSendListeners.add(listener)
    return () => void this.transactions.acceptedSendListeners.delete(listener)
  }
  admittedSendCount = (id: string) => this.transactions.admittedSendCount(id)
  queueTail = (): Promise<unknown> => this.transactions.queueTail()
  drain = (): Promise<void> => this.transactions.drain()
  commitOperationReceipt = (receipt: JournalOperationReceipt) =>
    this.transactions.commitReceipt(receipt)
  readCommandReceipt = (...args: Parameters<AgentSessionStoreTransactions['readCommandReceipt']>) =>
    this.transactions.readCommandReceipt(...args)
  replaceSessionOptions = (args: AgentSessionOptionsReplacement): Promise<Rec> =>
    this.updateRecord(args.sessionId, { kind: 'options', args })
  replaceAtRestOptions = (replacements: readonly AtRestAgentSessionOptionsReplacement[]) =>
    this.commitStoreCommand({ kind: 'replace-options-batch', replacements })
}
