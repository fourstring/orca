// Worker-only SQLite schema fingerprint and cutoff boundary validation for Antigravity stores.

import type SyncDatabase from '../sqlite/sync-database'
import {
  AntigravityForkBoundaryError,
  AntigravitySchemaUnsupportedError
} from './antigravity-checkpoint-fork-contract'
import { plannerResponsePayloadHasToolCalls } from './antigravity-trajectory-proto-index'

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
const KNOWN_TABLES = new Set([
  ...Object.keys(REQUIRED_SCHEMA),
  'parent_references',
  'battle_mode_infos'
])

export function quoteSqliteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`
}

export function sqliteRowNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  return typeof value === 'bigint' ? Number(value) : null
}

export function sqliteRowBytes(value: unknown): Uint8Array | null {
  if (value instanceof Uint8Array) {
    return value
  }
  return ArrayBuffer.isView(value)
    ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    : null
}

function readTableColumns(db: SyncDatabase, table: string): string[] {
  const raw = db.pragma(`table_info(${quoteSqliteIdent(table)})`)
  if (!Array.isArray(raw)) {
    return []
  }
  return raw.flatMap((row) =>
    typeof row === 'object' && row !== null && 'name' in row && typeof row.name === 'string'
      ? [row.name]
      : []
  )
}

export type AntigravitySqliteSchema = {
  tableDdls: string[]
  indexDdls: string[]
  columnsByTable: Map<string, string[]>
}

export function validateAntigravitySchemaAndReadDdl(srcDb: SyncDatabase): AntigravitySqliteSchema {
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
  for (const table of tableNames) {
    if (KNOWN_TABLES.has(table)) {
      continue
    }
    const nonEmpty = srcDb.prepare(`SELECT 1 FROM ${quoteSqliteIdent(table)} LIMIT 1`).get()
    if (nonEmpty !== undefined) {
      throw new AntigravitySchemaUnsupportedError(
        `Antigravity conversation database contains unsupported non-empty table: ${table}`
      )
    }
  }
  const indexDdls = srcDb
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL")
    .all()
    .flatMap((row) => (typeof row.sql === 'string' ? [row.sql] : []))
  return { tableDdls, indexDdls, columnsByTable }
}

export function validateAntigravityCutoffBoundary(srcDb: SyncDatabase, cutStepIdx: number): number {
  const cutRow = srcDb
    .prepare('SELECT idx, step_type, status, step_payload FROM steps WHERE idx = ?')
    .get(cutStepIdx)
  if (!cutRow) {
    throw new AntigravityForkBoundaryError(`Cutoff step ${cutStepIdx} does not exist.`)
  }
  const stepType = sqliteRowNumber(cutRow.step_type)
  const status = sqliteRowNumber(cutRow.status)
  if (stepType !== PLANNER_RESPONSE_STEP_TYPE || status !== DONE_STEP_STATUS) {
    throw new AntigravityForkBoundaryError(
      `Cutoff step ${cutStepIdx} is not a finished PLANNER_RESPONSE (step_type=${String(stepType)}, status=${String(status)}).`
    )
  }
  const payload = sqliteRowBytes(cutRow.step_payload)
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
  if (nextRow && sqliteRowNumber(nextRow.step_type) === GENERIC_TOOL_RESULT_STEP_TYPE) {
    throw new AntigravityForkBoundaryError(
      `Cutoff step ${cutStepIdx} is followed by a tool-result step.`
    )
  }
  const maxIdx = sqliteRowNumber(
    srcDb.prepare('SELECT MAX(idx) AS maxIdx FROM steps').get()?.maxIdx
  )
  if (maxIdx === null || maxIdx < cutStepIdx) {
    throw new AntigravityForkBoundaryError(`Invalid step bounds for cutoff ${cutStepIdx}.`)
  }
  return maxIdx
}
