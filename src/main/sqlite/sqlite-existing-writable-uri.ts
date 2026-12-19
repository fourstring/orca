import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DatabaseSync } from 'node:sqlite'

type SqlitePath = ConstructorParameters<typeof DatabaseSync>[0]

function sqlitePathToString(path: SqlitePath): string | null {
  if (typeof path === 'string') {
    return path
  }
  if (path instanceof URL) {
    return fileURLToPath(path)
  }
  return Buffer.isBuffer(path) ? path.toString('utf8') : null
}

/** Encodes a filesystem path as a SQLite URI (`mode=rw`) so sqlite3_open_v2 never creates a missing file. */
export function toSqliteExistingWritableUri(path: SqlitePath): string | null {
  const raw = sqlitePathToString(path)
  if (!raw || raw === ':memory:') {
    return null
  }
  const abs = resolve(raw)
  const encodeSegment = (segment: string, index: number, isDrive: boolean): string =>
    isDrive && index === 0 && /^[A-Za-z]:$/.test(segment) ? segment : encodeURIComponent(segment)
  if (process.platform === 'win32') {
    let normalized = abs
    if (normalized.startsWith('\\\\?\\UNC\\')) {
      normalized = `\\\\${normalized.slice(8)}`
    } else if (normalized.startsWith('\\\\?\\')) {
      normalized = normalized.slice(4)
    }
    normalized = normalized.replace(/\\/g, '/')
    if (normalized.startsWith('//')) {
      const rest = normalized
        .slice(2)
        .split('/')
        .map((segment, index) => encodeSegment(segment, index, false))
        .join('/')
      return `file:////${rest}?mode=rw`
    }
    const isDrive = /^[A-Za-z]:\//.test(normalized)
    const trimmed = normalized.startsWith('/') ? normalized.slice(1) : normalized
    const encoded = trimmed
      .split('/')
      .map((segment, index) => encodeSegment(segment, index, isDrive))
      .join('/')
    return `file:///${encoded}?mode=rw`
  }
  const trimmed = abs.startsWith('/') ? abs.slice(1) : abs
  const encoded = trimmed
    .split('/')
    .map((segment, index) => encodeSegment(segment, index, false))
    .join('/')
  return `file:///${encoded}?mode=rw`
}
