import type Database from '../../sqlite/sync-database'
import { storageCapacityErrorCode } from '../../../shared/errors/storage-capacity-error'
import { isSqliteDriverError } from '../../sqlite/sqlite-read-failure'
import { invalidateSqliteTableSnapshotsOnRollback } from '../../runtime/agent-session/records/agent-session-background-meta'
import { DeleteAdmission } from '../../runtime/agent-session/records/agent-session-record-forget'
import { settleJournalLazyOutputs } from './journal-stored-output'

export type JournalSqlBatchOutcome<Value> =
  | { committed: true; value: Value }
  | { committed: false; error: unknown }

export type JournalSqlBatchResult<Value> = {
  outcomes: JournalSqlBatchOutcome<Value>[]
}

type BatchState = { held: Map<string, Database.Database>; guards: Int32Array[] }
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

function isForkMaintenance(request: unknown): boolean {
  if (!request || typeof request !== 'object' || !('command' in request)) {
    return false
  }
  const { command } = request
  if (
    !command ||
    typeof command !== 'object' ||
    !('type' in command) ||
    command.type !== 'maintenance'
  ) {
    return false
  }
  const operation = 'operation' in command ? command.operation : command
  return (
    typeof operation === 'object' &&
    operation !== null &&
    'kind' in operation &&
    typeof operation.kind === 'string' &&
    operation.kind.startsWith('fork-')
  )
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
    const held = new Map<string, Database.Database>()
    const guards: Int32Array[] = []
    const sealed: Int32Array[] = []
    const settleSealed = (state: number) => {
      for (const fence of sealed) {
        Atomics.store(fence, 0, state)
      }
      sealed.length = 0
    }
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
      batches.set(this.db, { held, guards })
      for (;;) {
        this.db.exec('BEGIN IMMEDIATE')
        began = true
        for (const command of drain) {
          outcomes.push(await this.runCommand(() => apply(command), held, guards))
        }
        let revoked = false
        if (guards.length) {
          for (const fence of new Set(guards)) {
            if (
              Atomics.compareExchange(
                fence,
                0,
                DeleteAdmission.open,
                DeleteAdmission.committing
              ) === DeleteAdmission.open
            ) {
              sealed.push(fence)
            } else {
              revoked = true
            }
          }
        }
        if (!revoked) {
          committing = true
          this.db.exec('COMMIT')
          settleSealed(DeleteAdmission.committed)
          break
        }
        this.db.exec('ROLLBACK')
        invalidateSqliteTableSnapshotsOnRollback(this.db)
        releaseSince(held, 0)
        settleSealed(DeleteAdmission.aborted)
        if (drain.some(isForkMaintenance)) {
          throw new JournalSqlBatchError(
            'rolled-back',
            new Error('guarded commit admission revoked')
          )
        }
        outcomes.length = guards.length = 0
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
      settleSealed(indeterminate ? DeleteAdmission.committed : DeleteAdmission.aborted)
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
    held: BatchState['held'],
    guards: Int32Array[]
  ): Promise<JournalSqlBatchOutcome<Value>> {
    const priorReservations = held.size
    const priorGuards = guards.length
    for (let attempt = 0; ; attempt++) {
      this.db.exec('SAVEPOINT journal_command')
      let failure: JournalSqlBatchOutcome<Value> | undefined
      try {
        const value = await apply()
        // Restored from this command's state: a later write in the batch may bump its revision.
        settleJournalLazyOutputs(value)
        if (
          guards.length === priorGuards ||
          guards
            .slice(priorGuards)
            .every((fence) => Atomics.load(fence, 0) === DeleteAdmission.open)
        ) {
          this.db.exec('RELEASE journal_command')
          return { committed: true, value }
        }
        if (attempt > 0) {
          throw new Error('guarded command admission revoked')
        }
      } catch (error) {
        if (!this.db.isTransaction) {
          throw error
        }
        failure = { committed: false, error }
      }
      this.db.exec('ROLLBACK TO journal_command; RELEASE journal_command')
      releaseSince(held, priorReservations)
      guards.length = priorGuards
      invalidateSqliteTableSnapshotsOnRollback(this.db)
      if (failure) {
        return failure
      }
    }
  }
}
