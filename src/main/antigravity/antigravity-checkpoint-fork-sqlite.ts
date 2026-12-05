// Worker-only SQLite schema validation, cutoff boundary checks, and streaming truncation clone.

import { randomUUID } from 'node:crypto'
import SyncDatabase from '../sqlite/sync-database'
import type { SqliteBindings, SqliteRow } from '../sqlite/sqlite-statement'
import {
  AntigravityForkBoundaryError,
  AntigravitySchemaUnsupportedError
} from './antigravity-checkpoint-fork-contract'
import {
  findExecutorMetadataCutoff,
  findGenMetadataCutoff,
  parseGenMetadataRecord,
  plannerResponsePayloadHasToolCalls,
  type IndexedBlobRow
} from './antigravity-trajectory-proto-index'

const PLANNER_RESPONSE_STEP_TYPE = 15
const GENERIC_TOOL_RESULT_STEP_TYPE = 132
const DONE_STEP_STATUS = 3

const REQUIRED_SCHEMA: Readonly<Record<string, readonly string[]>> = {
  trajectory_meta: ['trajectory_id', 'cascade_id', 'trajectory_type', 'source'],
  steps: ['idx', 'step_type', 'status', 'step_payload'],
  gen_metadata: ['idx', 'data'],
  executor_metadata: ['idx', 'data'],
  trajectory_metadata_blob: ['id', 'data']
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

function toNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  return typeof value === 'bigint' ? Number(value) : null
}

function toUint8Array(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) {
    return value
  }
  return ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : null
}

function readTableColumns(db: SyncDatabase, table: string): string[] {
  const raw = db.pragma(`table_info(${quoteIdent(table)})`)
  if (!Array.isArray(raw)) {
    return []
  }
  return raw.flatMap((row) =>
    typeof row === 'object' && row !== null && 'name' in row && typeof row.name === 'string'
      ? [row.name]
      : []
  )
}

function validateSchemaAndReadDdl(srcDb: SyncDatabase): {
  tableDdls: string[]
  indexDdls: string[]
  columnsByTable: Map<string, string[]>
} {
  const tableNames = new Set<string>()
  const tableDdls: string[] = []
  for (const row of srcDb
    .prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
    )
    .all()) {
    if (typeof row.name === 'string' && typeof row.sql === 'string') {
      tableNames.add(row.name)
      tableDdls.push(row.sql)
    }
  }
  const columnsByTable = new Map<string, string[]>()
  for (const [table, requiredCols] of Object.entries(REQUIRED_SCHEMA)) {
    if (!tableNames.has(table)) {
      throw new AntigravitySchemaUnsupportedError(`Missing required Antigravity table: ${table}`)
    }
    const cols = readTableColumns(srcDb, table)
    const missing = requiredCols.find((col) => !cols.includes(col))
    if (missing) {
      throw new AntigravitySchemaUnsupportedError(
        `Missing required column ${table}.${missing} in Antigravity conversation database.`
      )
    }
    columnsByTable.set(table, cols)
  }
  if (tableNames.has('battle_mode_infos')) {
    columnsByTable.set('battle_mode_infos', readTableColumns(srcDb, 'battle_mode_infos'))
  }
  const indexDdls = srcDb
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
    .all()
    .flatMap((row) => (typeof row.sql === 'string' ? [row.sql] : []))
  return { tableDdls, indexDdls, columnsByTable }
}

function validateCutoffBoundary(srcDb: SyncDatabase, cutStepIdx: number): number {
  const cutRow = srcDb
    .prepare('SELECT idx, step_type, status, step_payload FROM steps WHERE idx = ?')
    .get(cutStepIdx)
  if (!cutRow) {
    throw new AntigravityForkBoundaryError(`Cutoff step ${cutStepIdx} does not exist.`)
  }
  const stepType = toNumber(cutRow.step_type)
  const status = toNumber(cutRow.status)
  if (stepType !== PLANNER_RESPONSE_STEP_TYPE || status !== DONE_STEP_STATUS) {
    throw new AntigravityForkBoundaryError(
      `Cutoff step ${cutStepIdx} is not a finished PLANNER_RESPONSE (step_type=${String(stepType)}, status=${String(status)}).`
    )
  }
  const payload = toUint8Array(cutRow.step_payload)
  if (payload && payload.length > 0) {
    const hasToolCalls = plannerResponsePayloadHasToolCalls(payload)
    if (hasToolCalls === null) {
      throw new AntigravitySchemaUnsupportedError(
        `Step ${cutStepIdx} has unsupported protobuf encoding.`
      )
    }
    if (hasToolCalls) {
      throw new AntigravityForkBoundaryError(`Cutoff step ${cutStepIdx} has unclosed tool_calls.`)
    }
  }
  const nextRow = srcDb.prepare('SELECT step_type FROM steps WHERE idx = ?').get(cutStepIdx + 1)
  if (nextRow && toNumber(nextRow.step_type) === GENERIC_TOOL_RESULT_STEP_TYPE) {
    throw new AntigravityForkBoundaryError(
      `Cutoff step ${cutStepIdx} is followed by a tool-result step.`
    )
  }
  const maxIdx = toNumber(srcDb.prepare('SELECT MAX(idx) AS maxIdx FROM steps').get()?.maxIdx)
  if (maxIdx === null || maxIdx < cutStepIdx) {
    throw new AntigravityForkBoundaryError(`Invalid step bounds for cutoff ${cutStepIdx}.`)
  }
  return maxIdx
}

function readIndexedBlobRow(db: SyncDatabase, table: string, pos: number): IndexedBlobRow {
  const row = db
    .prepare(`SELECT idx, data FROM ${quoteIdent(table)} ORDER BY idx LIMIT 1 OFFSET ?`)
    .get(pos)
  const idx = toNumber(row?.idx)
  const data = toUint8Array(row?.data)
  if (idx === null || !data) {
    throw new AntigravitySchemaUnsupportedError(
      `Antigravity ${table} row at offset ${pos} is unreadable.`
    )
  }
  return { idx, data }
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
  const quotedCols = columns.map(quoteIdent).join(', ')
  const selectStmt = srcDb.prepare(`SELECT ${quotedCols} FROM ${quoteIdent(table)}${whereSql}`)
  const insertStmt = dstDb.prepare(
    `INSERT INTO ${quoteIdent(table)} (${quotedCols}) VALUES (${columns.map(() => '?').join(', ')})`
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

function openValidatedSource(sourceDbPath: string) {
  let srcDb: SyncDatabase | null = null
  try {
    srcDb = new SyncDatabase(sourceDbPath, { readonly: true, fileMustExist: true, timeout: 100 })
    return { srcDb, schema: validateSchemaAndReadDdl(srcDb) }
  } catch (error) {
    srcDb?.close()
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
  input: { newSessionId: string; cutStepIdx: number; maxGenIdx: number; maxSourceStepIdx: number }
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
          const blob = toUint8Array(row.data)
          const turnId = blob ? parseGenMetadataRecord(blob).turnId : null
          if (turnId) {
            retainedTurnIds.add(turnId)
          }
          return row
        })
      : 0
  const execCount =
    toNumber(srcDb.prepare('SELECT COUNT(*) AS c FROM executor_metadata').get()?.c) ?? 0
  const { maxExecIdx } = findExecutorMetadataCutoff(
    execCount,
    (pos) => readIndexedBlobRow(srcDb, 'executor_metadata', pos),
    input.cutStepIdx,
    input.maxSourceStepIdx,
    retainedTurnIds
  )
  const copiedExecutorMetadata =
    maxExecIdx >= 0 ? copy('executor_metadata', ' WHERE idx <= ? ORDER BY idx', [maxExecIdx]) : 0
  copy('trajectory_metadata_blob')
  if (cols.has('battle_mode_infos')) {
    copy('battle_mode_infos')
  }
  return { stepCount, copiedGenMetadata, copiedExecutorMetadata }
}

export function cloneTruncatedAntigravityDatabase(input: {
  sourceDbPath: string
  tempDbPath: string
  newSessionId: string
  cutStepIdx: number
}): ClonedAntigravityDbCounts {
  const { srcDb, schema } = openValidatedSource(input.sourceDbPath)
  let dstDb: SyncDatabase | null = null
  try {
    const maxSourceStepIdx = validateCutoffBoundary(srcDb, input.cutStepIdx)
    const genCount = toNumber(srcDb.prepare('SELECT COUNT(*) AS c FROM gen_metadata').get()?.c) ?? 0
    const { maxGenIdx } = findGenMetadataCutoff(
      genCount,
      (pos) => readIndexedBlobRow(srcDb, 'gen_metadata', pos),
      input.cutStepIdx,
      maxSourceStepIdx
    )
    dstDb = new SyncDatabase(input.tempDbPath)
    dstDb.exec('PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF;')
    for (const pragmaName of ['user_version', 'application_id'] as const) {
      const value = toNumber(srcDb.pragma(pragmaName, { simple: true }))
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
      srcDb.close()
    }
  }
}
