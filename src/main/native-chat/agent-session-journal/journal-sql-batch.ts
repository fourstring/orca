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

type BatchState = {
  held: Map<string, Database>
  guards: Int32Array[]
  publicationFences: Int32Array[]
}
const batches = new WeakMap<Database.Database, BatchState>()

export function registerJournalBatchAdmissionFence(
  domain: Database.Database,
  fence: Int32Array
): boolean {
  const batch = batches.get(domain)
  if (!batch || !domain.isTransaction || Atomics.load(fence, 0) !== DeleteAdmission.open) {
    return false
  }
  batch.guards.push(fence)
  return true
}

export function registerJournalBatchPublicationFence(
  domain: Database,
  fence?: Int32Array
): boolean {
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
  batch.publicationFences.push(fence)
  return true
}

function publish(fences: Int32Array[]): boolean {
  const [first, ...remaining] = new Set(fences)
  if (fences.some((fence) => Atomics.load(fence, 0) !== 1)) {
    return false
  }
  try {
    commitAgentSessionPublicationFence(first)
  } catch {
    return false
  }
  remaining.forEach(commitAgentSessionPublicationFence)
  return true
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
    super(batchFailureMessage(cause), { cause })
  }
}

// The worker transport keeps only the message, so carry the cause's text in it.
function batchFailureMessage(cause: unknown): string {
  if (cause instanceof JournalSqlBatchError) {
    return cause.message
  }
  return cause instanceof Error
    ? `journal SQL batch failed: ${cause.message}`
    : 'journal SQL batch failed'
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
    const pragmas =
      durability === 'retirement'
        ? ['synchronous', 'busy_timeout', 'fullfsync', 'checkpoint_fullfsync'].map(
            (name) => [name, this.db.pragma(name, { simple: true })] as const
          )
        : []
    let began = false
    let committing = false
    let failed: JournalSqlBatchError | undefined
    const admissions = new DeleteAdmissionBatch()
    const batch: BatchState = { held: new Map(), guards: admissions.guards, publicationFences: [] }
    const { held, guards, publicationFences } = batch
    try {
      await this.checkpoint?.beforeWrite(urgent)
      if (durability !== 'normal') {
        this.db.pragma('synchronous=FULL')
        if (durability === 'retirement') {
          this.db.pragma('busy_timeout=0')
          this.db.pragma('fullfsync=ON')
          this.db.pragma('checkpoint_fullfsync=ON')
        }
      }
      batches.set(this.db, batch)
      for (;;) {
        this.db.exec('BEGIN IMMEDIATE')
        began = true
        for (const command of drain) {
          outcomes.push(await this.runCommand(() => apply(command), batch))
        }
        const admitted = !guards.length || admissions.seal()
        if (admitted && (!publicationFences.length || publish(publicationFences))) {
          committing = true
          this.db.exec('COMMIT')
          admissions.settle(DeleteAdmission.committed)
          break
        }
        this.db.exec('ROLLBACK')
        invalidateSqliteTableSnapshotsOnRollback(this.db)
        const hasFork = drain.some(isForkMaintenance)
        admissions.settle(hasFork ? DeleteAdmission.aborted : DeleteAdmission.open)
        releaseSince(held, 0)
        if (hasFork) {
          throw new Error(admitted ? 'bot_link_target_changed' : 'guarded commit admission revoked')
        }
        outcomes.length = guards.length = publicationFences.length = 0
        began = false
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
      admissions.settle(indeterminate ? DeleteAdmission.committed : DeleteAdmission.aborted)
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
          if (durability === 'retirement') {
            for (const [name, value] of pragmas) {
              this.db.pragma(`${name}=${Number(value)}`)
            }
          } else {
            this.db.pragma('synchronous=NORMAL')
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
    { held, guards, publicationFences }: BatchState
  ): Promise<JournalSqlBatchOutcome<Value>> {
    const priorReservations = held.size
    const priorGuards = guards.length
    const priorPubFences = publicationFences.length
    let previousCount = Infinity
    for (;;) {
      this.db.exec('SAVEPOINT journal_command')
      let failure: JournalSqlBatchOutcome<Value> | undefined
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
        failure = { committed: false, error }
      }
      this.db.exec('ROLLBACK TO journal_command; RELEASE journal_command')
      releaseSince(held, priorReservations)
      guards.length = priorGuards
      publicationFences.length = priorPubFences
      invalidateSqliteTableSnapshotsOnRollback(this.db)
      if (failure) {
        return failure
      }
    }
  }
}
