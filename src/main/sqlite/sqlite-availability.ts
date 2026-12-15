import { hasNodeSqliteReaderApi } from './node-sqlite-reader-api'

export function isSqliteAvailable(): boolean {
  try {
    const sqlite: unknown = process.getBuiltinModule?.('node:sqlite')
    return hasNodeSqliteReaderApi(sqlite)
  } catch {
    return false
  }
}
