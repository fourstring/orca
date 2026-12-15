import type Database from '../../sqlite/sync-database'
import { storageCapacityErrorCode } from '../../../shared/errors/storage-capacity-error'
import { isSqliteDriverError } from '../../sqlite/sqlite-read-failure'
import * as snapshots from '../../runtime/agent-session/records/agent-session-background-meta'
import * as deletion from '../../runtime/agent-session/records/agent-session-record-forget'
import type { JournalCheckpointOwner } from './database/journal-checkpoint-owner'
import { commitAgentSessionPublicationFence } from '../../runtime/agent-session/agent-session-publication-fence'
import { acknowledgeJournalForkStages, rollbackJournalForkStages } from './journal-fork-stage-state'
import { settleJournalLazyOutputs } from './journal-stored-output'

export type JournalSqlBatchOutcome<Value> = { committed: true; value: Value } | FailedCommand
type FailedCommand = { committed: false; error: unknown }

export type JournalSqlBatchResult<Value> = { outcomes: JournalSqlBatchOutcome<Value>[] }

const { DeleteAdmission } = deletion
class BatchState extends deletion.DeleteAdmissionBatch {
  readonly held = new Map<string, Database>()
  publicationFence: Int32Array | null = null
  commandOwnsPublicationFence = false
  postSplit = false
  chunkHasFork = false
}
export class SplitBatch extends Error {}
const batches = new WeakMap<Database, BatchState>()

function fenceBatch(domain: Database) {
  const batch = domain.isTransaction ? batches.get(domain) : undefined
  if (batch?.postSplit && batch.chunkHasFork) {
    throw new SplitBatch()
  }
  return batch
}

export function registerJournalBatchAdmissionFence(domain: Database, fence: Int32Array) {
  const batch = fenceBatch(domain)
  if (batch && Atomics.load(fence, 0) === DeleteAdmission.open) {
    batch.guards.push(fence)
    return true
  }
  return false
}

export function registerJournalBatchPublicationFence(domain: Database, fence?: Int32Array) {
  const batch = fence && fenceBatch(domain)
  if (!fence || !batch) {
    return !fence
  }
  if (Atomics.load(fence, 0) !== 1) {
    throw targetChanged()
  }
  batch.publicationFence ??= fence
  if (batch.publicationFence !== fence) {
    throw batch.commandOwnsPublicationFence ? targetChanged() : new SplitBatch()
  }
  return true
}

const targetChanged = () => new Error('bot_link_target_changed')
function publish(fence: Int32Array): boolean {
  try {
    commitAgentSessionPublicationFence(fence)
    return true
  } catch {
    return false
  }
}

function maintenanceKind(request: unknown) {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object'
  const command = isRecord(request) && request.command
  const maintenance = isRecord(command) && command.type === 'maintenance' && command
  const op = maintenance && ('operation' in maintenance ? maintenance.operation : maintenance)
  const kind = isRecord(op) && op.kind
  return typeof kind === 'string' ? kind : undefined
}
const isRecordsInstall = (request: unknown) => maintenanceKind(request) === 'records-install'

function releaseReservation(connection: Database): void {
  try {
    if (connection.isTransaction) {
      connection.exec('ROLLBACK')
    }
  } finally {
    connection.close()
  }
}

function releaseSince(held: Map<string, Database>, start = 0): void {
  for (const [path, connection] of start ? [...held].slice(start) : held) {
    held.delete(path)
    try {
      releaseReservation(connection)
    } catch (error) {
      console.warn('[journal] releasing a database reservation failed', error)
    }
  }
}

export function reserveJournalBatchDatabase(
  domain: Database,
  path: string,
  open: () => Database,
  validate: (connection: Database) => boolean
): boolean {
  const held = batches.get(domain)?.held
  if (!held || !domain.isTransaction) {
    return false
  }
  const existing = held.get(path)
  if (existing) {
    return existing.isTransaction && validate(existing)
  }
  const connection = open()
  try {
    connection.exec('BEGIN IMMEDIATE')
    if (!validate(connection)) {
      return false
    }
    held.set(path, connection)
    return true
  } finally {
    if (!held.has(path)) {
      releaseReservation(connection)
    }
  }
}

export class JournalSqlBatchError extends Error {
  override readonly name = 'JournalSqlBatchError'

  constructor(
    readonly outcome: 'not-dispatched' | 'rolled-back' | 'indeterminate',
    cause: unknown,
    readonly rollback?: unknown
  ) {
    const prefix = 'journal SQL batch failed'
    const message = cause instanceof Error ? `${prefix}: ${cause.message}` : prefix
    super(cause instanceof JournalSqlBatchError ? cause.message : message, { cause })
  }
}

/** The worker passes a fixed drain boundary; callbacks and decoded state end with each SAVEPOINT. */
export class JournalSqlBatch {
  private failure: unknown

  constructor(
    private readonly db: Database,
    private readonly checkpoint?: Pick<JournalCheckpointOwner, 'beforeWrite' | 'afterCommit'>
  ) {}

  get fault(): unknown {
    return this.failure
  }

  /** Commands may await only microtasks: the worker owns the connection while one is open. */
  async run<Command, Value>(
    commands: readonly Command[],
    apply: (command: Command) => Value | Promise<Value>,
    durability: 'normal' | 'full' | 'retirement' = 'normal',
    urgent = false
  ): Promise<JournalSqlBatchResult<Value>> {
    if (this.failure) {
      throw new JournalSqlBatchError('not-dispatched', this.failure)
    }
    const outcomes: JournalSqlBatchOutcome<Value>[] = []
    if (commands.length === 0) {
      return { outcomes }
    }
    const drain = commands.slice()
    const retirement = durability === 'retirement'
    const settings = ['synchronous', 'busy_timeout', 'fullfsync', 'checkpoint_fullfsync']
    const pragmas = retirement
      ? settings.map((name) => [name, Number(this.db.pragma(name, { simple: true }))] as const)
      : [['synchronous', 'NORMAL'] as const]
    let began = false
    let committing = false
    let failed: JournalSqlBatchError | undefined
    const batch = new BatchState()
    const { held, guards } = batch
    const runCommand = async (request: Command) => {
      const { publicationFence } = batch
      const priorReservations = held.size
      const priorGuards = guards.length
      let previousCount = Infinity
      for (;;) {
        batch.commandOwnsPublicationFence = publicationFence === null
        this.db.exec('SAVEPOINT journal_command')
        let failure: FailedCommand | { split: true } | undefined
        try {
          const value = await apply(request)
          // Restored from this command's state: a later write in the batch may bump its revision.
          settleJournalLazyOutputs(value)
          const current = guards.slice(priorGuards)
          if (current.every((fence) => Atomics.load(fence, 0) === DeleteAdmission.open)) {
            this.db.exec('RELEASE journal_command')
            return { committed: true as const, value }
          }
          if (current.length >= previousCount) {
            throw new Error('guarded command admission revoked')
          }
          previousCount = current.length
        } catch (error) {
          if (isRecordsInstall(request)) {
            snapshots.markRecordInstallationRetryPending(this.db)
          }
          if (!this.db.isTransaction) {
            throw error
          }
          failure = error instanceof SplitBatch ? { split: true } : { committed: false, error }
        }
        this.db.exec('ROLLBACK TO journal_command; RELEASE journal_command')
        releaseSince(held, priorReservations)
        guards.length = priorGuards
        batch.publicationFence = publicationFence
        if (failure) {
          return failure
        }
      }
    }
    try {
      await this.checkpoint?.beforeWrite(urgent)
      if (durability !== 'normal') {
        this.db.pragma('synchronous=FULL')
        if (retirement) {
          this.db.exec('PRAGMA busy_timeout=0; PRAGMA fullfsync=ON; PRAGMA checkpoint_fullfsync=ON')
        }
      }
      batches.set(this.db, batch)
      let limit = drain.length
      while (outcomes.length < drain.length) {
        batch.postSplit = outcomes.length > 0
        batch.chunkHasFork = false
        this.db.exec('BEGIN IMMEDIATE')
        began = true
        const chunk: JournalSqlBatchOutcome<Value>[] = []
        for (let index = outcomes.length; index < limit; index++) {
          const request = drain[index]!
          const fork = maintenanceKind(request)?.startsWith('fork-') ?? false
          if (batch.postSplit && fork && (guards.length || batch.publicationFence)) {
            break
          }
          const result = await runCommand(request)
          if ('split' in result) {
            break
          }
          batch.chunkHasFork ||= fork && result.committed
          chunk.push(result)
        }
        const admitted = !guards.length || batch.seal()
        if (admitted && (!batch.publicationFence || publish(batch.publicationFence))) {
          committing = true
          this.db.exec('COMMIT')
          acknowledgeJournalForkStages(this.db)
          batch.settle(DeleteAdmission.committed)
          outcomes.push(...chunk)
          limit = drain.length
        } else {
          this.db.exec('ROLLBACK')
          limit = outcomes.length + chunk.length
          batch.settle(batch.chunkHasFork ? DeleteAdmission.aborted : DeleteAdmission.open)
          if (batch.chunkHasFork) {
            throw admitted ? targetChanged() : new Error('guarded commit admission revoked')
          }
        }
        releaseSince(held)
        guards.length = 0
        batch.publicationFence = null
        began = committing = false
      }
    } catch (cause) {
      if (drain.some(isRecordsInstall)) {
        snapshots.markRecordInstallationRetryPending(this.db)
      }
      let rollback: unknown
      let rolledBack = !this.db.isTransaction && storageCapacityErrorCode(cause) === 'SQLITE_FULL'
      if (this.db.isTransaction) {
        try {
          this.db.exec('ROLLBACK')
          rolledBack = true
        } catch (error) {
          rollback = error
        }
      }
      snapshots.invalidateSqliteTableSnapshotsOnRollback(this.db)
      // A COMMIT is settled only when SQLite itself rejected it and the rollback is confirmed.
      const indeterminate = rollback || (committing && !(rolledBack && isSqliteDriverError(cause)))
      batch.settle(indeterminate ? DeleteAdmission.committed : DeleteAdmission.aborted)
      const outcome = indeterminate ? 'indeterminate' : began ? 'rolled-back' : 'not-dispatched'
      failed = new JournalSqlBatchError(outcome, cause, rollback)
      if (indeterminate) {
        this.failure = failed
      } else if (outcomes.length > 0) {
        rollbackJournalForkStages(this.db)
        while (outcomes.length < drain.length) {
          outcomes.push({ committed: false, error: failed })
        }
        failed = undefined
      }
    } finally {
      batches.delete(this.db)
      releaseSince(held)
      if (durability !== 'normal' && !this.db.isTransaction) {
        try {
          for (const [name, value] of pragmas) {
            this.db.pragma(`${name}=${value}`)
          }
        } catch (cause) {
          failed ??= new JournalSqlBatchError('indeterminate', cause)
          this.failure = failed
        }
      }
      this.checkpoint?.afterCommit()
    }
    if (failed) {
      throw failed
    }
    return { outcomes }
  }
}
