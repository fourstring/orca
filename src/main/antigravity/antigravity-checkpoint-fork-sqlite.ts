// Worker-only streaming SQLite truncation clone for Antigravity checkpoint forks.

import { randomUUID } from 'node:crypto'
import SyncDatabase from '../sqlite/sync-database'
import type { SqliteBindings, SqliteRow } from '../sqlite/sqlite-statement'
import {
  AntigravityForkBoundaryError,
  AntigravitySchemaUnsupportedError
} from './antigravity-checkpoint-fork-contract'
import {
  quoteSqliteIdent,
  sqliteRowBytes,
  sqliteRowNumber,
  validateAntigravityCutoffBoundary,
  validateAntigravitySchemaAndReadDdl
} from './antigravity-checkpoint-fork-schema'
import {
  findExecutorMetadataCutoff,
  findGenMetadataCutoff,
  parseExecutorMetadataRecord,
  parseGenMetadataRecord,
  rewriteTrajectoryMetadataCascadeId,
  type IndexedBlobRow,
  type IndexedBlobTableReader
} from './antigravity-trajectory-proto-index'

// 4 attempts * 30ms busy handler + [40, 100, 200]ms backoff = 460ms (< 500ms budget).
const READONLY_BUSY_TIMEOUT_MS = 30

function createIndexedBlobReader(db: SyncDatabase, table: string): IndexedBlobTableReader {
  const q = quoteSqliteIdent(table)
  const decode = (row: SqliteRow | undefined): IndexedBlobRow | null => {
    if (!row) {
      return null
    }
    const idx = sqliteRowNumber(row.idx)
    const data = sqliteRowBytes(row.data)
    if (idx === null || !data) {
      throw new AntigravitySchemaUnsupportedError(`Antigravity ${table} row is unreadable.`)
    }
    return { idx, data }
  }
  return {
    bounds: () => {
      const row = db.prepare(`SELECT MIN(idx) AS minIdx, MAX(idx) AS maxIdx FROM ${q}`).get()
      const minIdx = sqliteRowNumber(row?.minIdx)
      const maxIdx = sqliteRowNumber(row?.maxIdx)
      return minIdx === null || maxIdx === null ? null : { minIdx, maxIdx }
    },
    atOrAfter: (idx) =>
      decode(
        db.prepare(`SELECT idx, data FROM ${q} WHERE idx >= ? ORDER BY idx ASC LIMIT 1`).get(idx)
      ),
    atOrBefore: (idx) =>
      decode(
        db.prepare(`SELECT idx, data FROM ${q} WHERE idx <= ? ORDER BY idx DESC LIMIT 1`).get(idx)
      )
  }
}

function streamCopyTable(
  srcDb: SyncDatabase,
  dstDb: SyncDatabase,
  table: string,
  columns: readonly string[],
  whereSql = '',
  bindings: SqliteBindings = [],
  transform?: (row: SqliteRow) => SqliteRow
): number {
  const quotedCols = columns.map(quoteSqliteIdent).join(', ')
  const selectStmt = srcDb.prepare(
    `SELECT ${quotedCols} FROM ${quoteSqliteIdent(table)}${whereSql}`
  )
  const insertStmt = dstDb.prepare(
    `INSERT INTO ${quoteSqliteIdent(table)} (${quotedCols}) VALUES (${columns.map(() => '?').join(', ')})`
  )
  let count = 0
  for (const rawRow of selectStmt.iterate(...bindings)) {
    const row = transform ? transform(rawRow) : rawRow
    insertStmt.run(...columns.map((col) => row[col] ?? null))
    count += 1
  }
  return count
}

export type ClonedAntigravityDbCounts = {
  stepCount: number
  copiedGenMetadata: number
  copiedExecutorMetadata: number
}

function endReadTransaction(db: SyncDatabase): void {
  if (!db.isTransaction) {
    return
  }
  try {
    db.exec('COMMIT')
  } catch {
    try {
      db.exec('ROLLBACK')
    } catch {
      // Best-effort read transaction teardown before closing handle.
    }
  }
}

function openValidatedSource(sourceDbPath: string) {
  let srcDb: SyncDatabase | null = null
  try {
    srcDb = new SyncDatabase(sourceDbPath, {
      readonly: true,
      fileMustExist: true,
      timeout: READONLY_BUSY_TIMEOUT_MS
    })
    // Pin a single WAL read snapshot across schema, boundary, cutoff search, and table copies.
    srcDb.exec('BEGIN')
    return { srcDb, schema: validateAntigravitySchemaAndReadDdl(srcDb) }
  } catch (error) {
    if (srcDb) {
      endReadTransaction(srcDb)
      srcDb.close()
    }
    const message = error instanceof Error ? error.message : String(error)
    if (/file is not a database|SQLITE_NOTADB|malformed|encrypted/i.test(message)) {
      throw new AntigravitySchemaUnsupportedError(
        `Antigravity conversation database header is unreadable or encrypted: ${message}`
      )
    }
    throw error
  }
}

function copyFilteredRows(
  srcDb: SyncDatabase,
  dstDb: SyncDatabase,
  cols: ReadonlyMap<string, string[]>,
  input: {
    sourceSessionId: string
    newSessionId: string
    cutStepIdx: number
    maxGenIdx: number
    maxSourceStepIdx: number
  }
): ClonedAntigravityDbCounts {
  const retainedTurnIds = new Set<string>()
  const copy = (t: string, where = '', b: SqliteBindings = [], fn?: (r: SqliteRow) => SqliteRow) =>
    streamCopyTable(srcDb, dstDb, t, cols.get(t)!, where, b, fn)

  copy('trajectory_meta', '', [], (row) => ({
    ...row,
    trajectory_id: randomUUID(),
    cascade_id: input.newSessionId
  }))
  const stepCount = copy('steps', ' WHERE idx <= ? ORDER BY idx', [input.cutStepIdx])
  const copiedGenMetadata =
    input.maxGenIdx >= 0
      ? copy('gen_metadata', ' WHERE idx <= ? ORDER BY idx', [input.maxGenIdx], (row) => {
          const blob = sqliteRowBytes(row.data)
          if (!blob) {
            throw new AntigravitySchemaUnsupportedError('Unreadable gen_metadata blob.')
          }
          const parsed = parseGenMetadataRecord(blob)
          if (parsed.malformed) {
            throw new AntigravitySchemaUnsupportedError(
              `Antigravity gen_metadata row ${String(row.idx)} has unsupported protobuf encoding.`
            )
          }
          if (parsed.maxStepIdx > input.cutStepIdx) {
            throw new AntigravityForkBoundaryError(
              `Antigravity gen_metadata row ${String(row.idx)} exceeds cutoff ${input.cutStepIdx}.`
            )
          }
          if (parsed.turnId) {
            retainedTurnIds.add(parsed.turnId)
          }
          return row
        })
      : 0
  const { maxExecIdx } = findExecutorMetadataCutoff(
    createIndexedBlobReader(srcDb, 'executor_metadata'),
    input.cutStepIdx,
    input.maxSourceStepIdx,
    retainedTurnIds
  )
  const copiedExecutorMetadata =
    maxExecIdx >= 0
      ? copy('executor_metadata', ' WHERE idx <= ? ORDER BY idx', [maxExecIdx], (row) => {
          const blob = sqliteRowBytes(row.data)
          const parsed = blob ? parseExecutorMetadataRecord(blob) : null
          if (!parsed || parsed.malformed || parsed.lastStepIdx === null) {
            throw new AntigravitySchemaUnsupportedError(
              `Antigravity executor_metadata row ${String(row.idx)} has unsupported protobuf encoding.`
            )
          }
          if (parsed.lastStepIdx > input.cutStepIdx) {
            throw new AntigravityForkBoundaryError(
              `Antigravity executor_metadata row ${String(row.idx)} exceeds cutoff ${input.cutStepIdx}.`
            )
          }
          return row
        })
      : 0
  copy('trajectory_metadata_blob', '', [], (row) => {
    const blob = row.id === 'main' ? sqliteRowBytes(row.data) : null
    if (!blob) {
      return row
    }
    const rewritten = rewriteTrajectoryMetadataCascadeId(
      blob,
      input.sourceSessionId,
      input.newSessionId
    )
    if (rewritten === null) {
      throw new AntigravitySchemaUnsupportedError(
        'Antigravity trajectory_metadata_blob has unsupported protobuf encoding.'
      )
    }
    return { ...row, data: rewritten }
  })
  if (cols.has('battle_mode_infos')) {
    copy('battle_mode_infos')
  }
  return { stepCount, copiedGenMetadata, copiedExecutorMetadata }
}

export function cloneTruncatedAntigravityDatabase(input: {
  sourceDbPath: string
  tempDbPath: string
  sourceSessionId: string
  newSessionId: string
  cutStepIdx: number
}): ClonedAntigravityDbCounts {
  const { srcDb, schema } = openValidatedSource(input.sourceDbPath)
  let dstDb: SyncDatabase | null = null
  try {
    const maxSourceStepIdx = validateAntigravityCutoffBoundary(srcDb, input.cutStepIdx)
    const { maxGenIdx } = findGenMetadataCutoff(
      createIndexedBlobReader(srcDb, 'gen_metadata'),
      input.cutStepIdx,
      maxSourceStepIdx
    )
    dstDb = new SyncDatabase(input.tempDbPath)
    dstDb.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;')
    for (const pragmaName of ['user_version', 'application_id'] as const) {
      const value = sqliteRowNumber(srcDb.pragma(pragmaName, { simple: true }))
      if (value !== null && value !== 0) {
        dstDb.exec(`PRAGMA ${pragmaName} = ${Math.trunc(value)};`)
      }
    }
    for (const ddl of schema.tableDdls) {
      dstDb.exec(ddl)
    }
    dstDb.exec('BEGIN')
    let counts: ClonedAntigravityDbCounts
    try {
      counts = copyFilteredRows(srcDb, dstDb, schema.columnsByTable, {
        ...input,
        maxGenIdx,
        maxSourceStepIdx
      })
      dstDb.exec('COMMIT')
    } catch (error) {
      if (dstDb.isTransaction) {
        dstDb.exec('ROLLBACK')
      }
      throw error
    }
    for (const ddl of schema.indexDdls) {
      dstDb.exec(ddl)
    }
    const check = dstDb.pragma('quick_check', { simple: true })
    if (check !== 'ok') {
      throw new Error(`Antigravity forked SQLite quick_check failed: ${String(check)}`)
    }
    return counts
  } finally {
    try {
      dstDb?.close()
    } finally {
      endReadTransaction(srcDb)
      srcDb.close()
    }
  }
}
