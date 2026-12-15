import type Database from '../../sqlite/sync-database'
import { storageCapacityErrorCode } from '../../../shared/errors/storage-capacity-error'
import { isSqliteDriverError } from '../../sqlite/sqlite-read-failure'
import { invalidateSqliteTableSnapshotsOnRollback } from '../../runtime/agent-session/records/agent-session-background-meta'
import {
  DeleteAdmission,
  DeleteAdmissionBatch
} from '../../runtime/agent-session/records/agent-session-record-forget'
import { commitAgentSessionPublicationFence } from '../../runtime/agent-session/agent-session-publication-fence'
import { settleJournalLazyOutputs } from './journal-stored-output'

export type JournalSqlBatchOutcome<Value> =
  | { committed: true; value: Value }
  | { committed: false; error: unknown }

export type JournalSqlBatchResult<Value> = { outcomes: JournalSqlBatchOutcome<Value>[] }

class BatchState extends DeleteAdmissionBatch {
  readonly held = new Map<string, Database>()
  publicationFence: Int32Array | null = null
  commandOwnsPublicationFence = false
}
class SplitBatchForPublicationFence extends Error {}
const batches = new WeakMap<Database.Database, BatchState>()

export function registerJournalBatchAdmissionFence(domain: Database, fence: Int32Array) {
  const batch = batches.get(domain)
  if (!batch || !domain.isTransaction || Atomics.load(fence, 0) !== DeleteAdmission.open) {
    return false
  }
  batch.guards.push(fence)
  return true
}

export function registerJournalBatchPublicationFence(domain: Database, fence?: Int32Array) {
  if (!fence) {
    return true
  }
  const batch = batches.get(domain)
  if (!batch || !domain.isTransaction) {
    return false
  }
  if (Atomics.load(fence, 0) !== 1) {
    throw new Error('bot_link_target_changed')
  }
  if (!batch.publicationFence) {
    batch.publicationFence = fence
    batch.commandOwnsPublicationFence = true
  } else if (batch.publicationFence !== fence) {
    if (batch.commandOwnsPublicationFence) {
      throw new Error('bot_link_target_changed')
    }
    throw new SplitBatchForPublicationFence()
  }
  return true
}

function publish(fence: Int32Array): boolean {
  try {
    commitAgentSessionPublicationFence(fence)
    return true
  } catch {
    return false
  }
}

function isForkMaintenance(request: unknown): boolean {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object'
  const command = isRecord(request) ? request.command : null
  if (!isRecord(command) || command.type !== 'maintenance') {
    return false
  }
  const operation = 'operation' in command ? command.operation : command
  const kind = isRecord(operation) ? operation.kind : null
  return typeof kind === 'string' && kind.startsWith('fork-')
}

function releaseReservation(connection: Database.Database): void {
  try {
    if (connection.isTransaction) {
      connection.exec('ROLLBACK')
    }
  } finally {
    connection.close()
  }
}

function releaseSince(held: Map<string, Database.Database>, start: number): void {
  if (held.size === start) {
    return
  }
  for (const [path, connection] of [...held].slice(start)) {
    held.delete(path)
    try {
      releaseReservation(connection)
    } catch (error) {
      console.warn('[journal] releasing a database reservation failed', error)
    }
  }
}

export function reserveJournalBatchDatabase(
  domain: Database.Database,
  path: string,
  open: () => Database.Database,
  validate: (connection: Database.Database) => boolean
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
    private readonly db: Database.Database,
    private readonly checkpoint?: {
      beforeWrite(urgent?: boolean): Promise<void>
      afterCommit(): void
    }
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
    try {
      await this.checkpoint?.beforeWrite(urgent)
      if (durability !== 'normal') {
        this.db.pragma('synchronous=FULL')
        if (retirement) {
          this.db.pragma('busy_timeout=0')
          this.db.pragma('fullfsync=ON')
          this.db.pragma('checkpoint_fullfsync=ON')
        }
      }
      batches.set(this.db, batch)
      let cursor = 0
      let limit = drain.length
      while (cursor < drain.length) {
        this.db.exec('BEGIN IMMEDIATE')
        began = true
        const chunk: JournalSqlBatchOutcome<Value>[] = []
        for (let index = cursor; index < limit; index++) {
          const result = await this.runCommand(() => apply(drain[index]!), batch)
          if ('split' in result) {
            break
          }
          chunk.push(result)
        }
        const admitted = !guards.length || batch.seal()
        if (admitted && (!batch.publicationFence || publish(batch.publicationFence))) {
          committing = true
          this.db.exec('COMMIT')
          batch.settle(DeleteAdmission.committed)
          outcomes.push(...chunk)
          cursor += chunk.length
          limit = drain.length
        } else {
          this.db.exec('ROLLBACK')
          limit = cursor + chunk.length
          const hasFork = drain.slice(cursor, limit).some(isForkMaintenance)
          batch.settle(hasFork ? DeleteAdmission.aborted : DeleteAdmission.open)
          if (hasFork) {
            const reason = admitted ? 'bot_link_target_changed' : 'guarded commit admission revoked'
            throw new Error(reason)
          }
        }
        releaseSince(held, 0)
        guards.length = 0
        batch.publicationFence = null
        began = committing = false
      }
    } catch (cause) {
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
      invalidateSqliteTableSnapshotsOnRollback(this.db)
      // A COMMIT is settled only when SQLite itself rejected it and the rollback is confirmed.
      const indeterminate = rollback || (committing && !(rolledBack && isSqliteDriverError(cause)))
      batch.settle(indeterminate ? DeleteAdmission.committed : DeleteAdmission.aborted)
      failed = new JournalSqlBatchError(
        indeterminate ? 'indeterminate' : began ? 'rolled-back' : 'not-dispatched',
        cause,
        rollback
      )
      if (indeterminate) {
        this.failure = failed
      }
    } finally {
      batches.delete(this.db)
      releaseSince(held, 0)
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

  private async runCommand<Value>(
    apply: () => Value | Promise<Value>,
    batch: BatchState
  ): Promise<JournalSqlBatchOutcome<Value> | { split: true }> {
    const { held, guards, publicationFence } = batch
    const priorReservations = held.size
    const priorGuards = guards.length
    let previousCount = Infinity
    for (;;) {
      batch.commandOwnsPublicationFence = false
      this.db.exec('SAVEPOINT journal_command')
      let failure: JournalSqlBatchOutcome<Value> | { split: true } | undefined
      try {
        const value = await apply()
        // Restored from this command's state: a later write in the batch may bump its revision.
        settleJournalLazyOutputs(value)
        const current = guards.slice(priorGuards)
        if (current.every((fence) => Atomics.load(fence, 0) === DeleteAdmission.open)) {
          this.db.exec('RELEASE journal_command')
          return { committed: true, value }
        }
        if (current.length >= previousCount) {
          throw new Error('guarded command admission revoked')
        }
        previousCount = current.length
      } catch (error) {
        if (!this.db.isTransaction) {
          throw error
        }
        const split = error instanceof SplitBatchForPublicationFence
        failure = split ? { split: true } : { committed: false, error }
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
}
