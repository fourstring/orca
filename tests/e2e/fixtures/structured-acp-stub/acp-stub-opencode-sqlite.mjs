import { mkdirSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { homedir } from 'node:os'

let sqliteModulePromise = null

async function loadDatabaseSync() {
  if (!sqliteModulePromise) {
    sqliteModulePromise = import('node:sqlite').then((mod) => mod.DatabaseSync).catch(() => null)
  }
  return sqliteModulePromise
}

/**
 * Resolve an isolated OpenCode 2 SQLite DB path only when explicitly opted in via env,
 * preventing tests from mutating a developer's real `~/.local/share/opencode/opencode.db`.
 */
export function resolveStubOpenCodeDbPath(env = process.env) {
  const explicitOverride = env.ORCA_ACP_STUB_OPENCODE_DB?.trim()
  if (explicitOverride && explicitOverride !== ':memory:') {
    return explicitOverride
  }
  const opencodeDb = env.OPENCODE_DB?.trim()
  if (opencodeDb && opencodeDb !== ':memory:') {
    if (isAbsolute(opencodeDb)) {
      return opencodeDb
    }
    const home = (process.platform === 'win32' ? env.USERPROFILE : env.HOME) || homedir()
    const xdgDataHome = env.XDG_DATA_HOME?.trim()
    return join(xdgDataHome || join(home, '.local', 'share'), 'opencode', opencodeDb)
  }
  if (env.ORCA_ACP_STUB_SYNC_OPENCODE_DB === '1') {
    const xdgDataHome = env.XDG_DATA_HOME?.trim()
    if (xdgDataHome) {
      return join(xdgDataHome, 'opencode', 'opencode.db')
    }
  }
  return null
}

function ensureSchema(db) {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS session_v2 (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      parent_id TEXT,
      slug TEXT NOT NULL,
      directory TEXT NOT NULL,
      title TEXT,
      version TEXT NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      time_archived INTEGER,
      fork_session_id TEXT,
      fork_boundary TEXT
    );
    CREATE TABLE IF NOT EXISTS session_message (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      type TEXT NOT NULL,
      seq INTEGER NOT NULL,
      time_created INTEGER NOT NULL,
      time_updated INTEGER NOT NULL,
      data TEXT NOT NULL
    );
  `)
}

// Open, commit in a short write transaction, and immediately close so Windows never holds DB locks across processes.
async function withOpenCodeDb(dbPath, fn) {
  if (!dbPath) {
    return null
  }
  const DatabaseSync = await loadDatabaseSync()
  if (!DatabaseSync) {
    return null
  }
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    ensureSchema(db)
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn(db)
      db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Ignore rollback errors when the transaction already ended.
      }
      throw error
    }
  } finally {
    try {
      db.close()
    } catch {
      // Ignore close errors during teardown.
    }
  }
}

function parseJsonSafe(raw) {
  if (typeof raw !== 'string') {
    return null
  }
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function extractMessageTextFromRowData(type, data) {
  const parsed = parseJsonSafe(data)
  if (!parsed || typeof parsed !== 'object') {
    return ''
  }
  if (type === 'user' && typeof parsed.text === 'string') {
    return parsed.text
  }
  if (Array.isArray(parsed.content)) {
    return parsed.content
      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
      .join('')
  }
  return typeof parsed.text === 'string' ? parsed.text : ''
}

export async function readOpenCode2SessionHistory(dbPath, sessionId) {
  if (!dbPath || !sessionId) {
    return null
  }
  return withOpenCodeDb(dbPath, (db) => {
    const meta = db
      .prepare(
        'SELECT id, parent_id, directory, title, version, time_created, time_updated, fork_session_id FROM session_v2 WHERE id = ?'
      )
      .get(sessionId)
    if (!meta) {
      return null
    }
    const rows = db
      .prepare(
        'SELECT id, type, seq, time_created, time_updated, data FROM session_message WHERE session_id = ? ORDER BY seq ASC'
      )
      .all(sessionId)
    const history = []
    let current = null
    for (const row of rows) {
      if (row.type === 'user') {
        if (current) {
          history.push(current)
        }
        current = {
          turn: history.length + 1,
          userMessageId: row.id,
          assistantMessageId: null,
          idleMessageId: null,
          userText: extractMessageTextFromRowData('user', row.data),
          assistantText: undefined,
          outcome: 'succeeded',
          timestamp: Number(row.time_created) || Date.now()
        }
      } else if (row.type === 'assistant' && current) {
        current.assistantMessageId = row.id
        current.assistantText = extractMessageTextFromRowData('assistant', row.data)
      } else if (row.type === 'idle' && current) {
        current.idleMessageId = row.id
        const parsed = parseJsonSafe(row.data)
        if (typeof parsed?.outcome === 'string') {
          current.outcome = parsed.outcome
        }
      }
    }
    if (current) {
      history.push(current)
    }
    return {
      cwd: typeof meta.directory === 'string' ? meta.directory : undefined,
      parentSessionId: typeof meta.parent_id === 'string' ? meta.parent_id : null,
      forkedFromSessionId: typeof meta.fork_session_id === 'string' ? meta.fork_session_id : null,
      title: typeof meta.title === 'string' ? meta.title : undefined,
      createdAt: Number(meta.time_created) || Date.now(),
      updatedAt: Number(meta.time_updated) || Date.now(),
      history
    }
  })
}

export async function syncOpenCode2SessionCreated(dbPath, session) {
  await withOpenCodeDb(dbPath, (db) => {
    db.prepare(
      `INSERT OR IGNORE INTO session_v2
        (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated, time_archived, fork_session_id, fork_boundary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
    ).run(
      session.sessionId,
      'stub-project',
      session.parentSessionId ?? null,
      session.sessionId,
      session.cwd,
      session.title ?? 'Stub session',
      session.version,
      session.createdAt,
      session.updatedAt,
      session.forkedFromSessionId ?? null,
      session.forkBoundaryJson ?? null
    )
  })
}

export async function syncOpenCode2TurnAppended(dbPath, session, turn) {
  await withOpenCodeDb(dbPath, (db) => {
    db.prepare(
      `INSERT OR IGNORE INTO session_v2
        (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated, time_archived, fork_session_id, fork_boundary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
    ).run(
      session.sessionId,
      'stub-project',
      session.parentSessionId ?? null,
      session.sessionId,
      session.cwd,
      session.title ?? 'Stub session',
      session.version,
      session.createdAt,
      turn.timestamp,
      session.forkedFromSessionId ?? null,
      session.forkBoundaryJson ?? null
    )
    const row = db
      .prepare('SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM session_message WHERE session_id = ?')
      .get(session.sessionId)
    let seq = Number(row?.maxSeq ?? 0)
    const insertMessage = db.prepare(
      `INSERT OR REPLACE INTO session_message
        (id, session_id, type, seq, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    seq += 1
    insertMessage.run(
      turn.userMessageId,
      session.sessionId,
      'user',
      seq,
      turn.timestamp,
      turn.timestamp,
      JSON.stringify({
        id: turn.userMessageId,
        type: 'user',
        text: turn.userText,
        time: { created: turn.timestamp }
      })
    )
    if (turn.assistantMessageId && turn.assistantText !== undefined) {
      seq += 1
      insertMessage.run(
        turn.assistantMessageId,
        session.sessionId,
        'assistant',
        seq,
        turn.timestamp,
        turn.timestamp,
        JSON.stringify({
          id: turn.assistantMessageId,
          type: 'assistant',
          content: [{ type: 'text', text: turn.assistantText }],
          time: { created: turn.timestamp }
        })
      )
    }
    if (turn.idleMessageId) {
      seq += 1
      insertMessage.run(
        turn.idleMessageId,
        session.sessionId,
        'idle',
        seq,
        turn.timestamp,
        turn.timestamp,
        JSON.stringify({
          id: turn.idleMessageId,
          type: 'idle',
          outcome: turn.outcome ?? 'succeeded'
        })
      )
    }
    db.prepare('UPDATE session_v2 SET time_updated = ? WHERE id = ?').run(
      turn.timestamp,
      session.sessionId
    )
  })
}

/**
 * Persist a forked OpenCode 2 session matching Orca's `readOpenCode2ForkCoverage` provenance checks:
 * every copied row has `id = msg_<forkPrefix>_<seq>` matching the source session's `(seq, type)` up to `fork_boundary`.
 */
export async function syncOpenCode2SessionForked(dbPath, sourceSession, forkedSession, forkPrefix) {
  return withOpenCodeDb(dbPath, (db) => {
    const now = forkedSession.createdAt
    const sourceRows = db
      .prepare(
        'SELECT id, type, seq, time_created, time_updated, data FROM session_message WHERE session_id = ? ORDER BY seq ASC'
      )
      .all(sourceSession.sessionId)

    let effectiveSourceRows = sourceRows
    if (effectiveSourceRows.length === 0 && sourceSession.history.length > 0) {
      db.prepare(
        `INSERT OR IGNORE INTO session_v2
          (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated, time_archived, fork_session_id, fork_boundary)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL)`
      ).run(
        sourceSession.sessionId,
        'stub-project',
        sourceSession.parentSessionId ?? null,
        sourceSession.sessionId,
        sourceSession.cwd,
        sourceSession.title ?? 'Stub session',
        sourceSession.version,
        sourceSession.createdAt,
        now
      )
      const insertSource = db.prepare(
        `INSERT OR REPLACE INTO session_message
          (id, session_id, type, seq, time_created, time_updated, data)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      let seq = 0
      effectiveSourceRows = []
      for (const entry of sourceSession.history) {
        seq += 1
        const userRow = {
          id: entry.userMessageId,
          type: 'user',
          seq,
          time_created: entry.timestamp,
          time_updated: entry.timestamp,
          data: JSON.stringify({ id: entry.userMessageId, type: 'user', text: entry.userText })
        }
        insertSource.run(
          userRow.id,
          sourceSession.sessionId,
          userRow.type,
          userRow.seq,
          userRow.time_created,
          userRow.time_updated,
          userRow.data
        )
        effectiveSourceRows.push(userRow)

        if (entry.assistantMessageId) {
          seq += 1
          const assistantRow = {
            id: entry.assistantMessageId,
            type: 'assistant',
            seq,
            time_created: entry.timestamp,
            time_updated: entry.timestamp,
            data: JSON.stringify({
              id: entry.assistantMessageId,
              type: 'assistant',
              content: [{ type: 'text', text: entry.assistantText ?? '' }]
            })
          }
          insertSource.run(
            assistantRow.id,
            sourceSession.sessionId,
            assistantRow.type,
            assistantRow.seq,
            assistantRow.time_created,
            assistantRow.time_updated,
            assistantRow.data
          )
          effectiveSourceRows.push(assistantRow)
        }
        if (entry.idleMessageId) {
          seq += 1
          const idleRow = {
            id: entry.idleMessageId,
            type: 'idle',
            seq,
            time_created: entry.timestamp,
            time_updated: entry.timestamp,
            data: JSON.stringify({
              id: entry.idleMessageId,
              type: 'idle',
              outcome: entry.outcome ?? 'succeeded'
            })
          }
          insertSource.run(
            idleRow.id,
            sourceSession.sessionId,
            idleRow.type,
            idleRow.seq,
            idleRow.time_created,
            idleRow.time_updated,
            idleRow.data
          )
          effectiveSourceRows.push(idleRow)
        }
      }
    }

    const lastSourceRow = effectiveSourceRows.at(-1) ?? null
    const forkBoundaryJson = lastSourceRow
      ? JSON.stringify({ type: 'through', messageID: lastSourceRow.id })
      : null

    db.prepare(
      `INSERT OR REPLACE INTO session_v2
        (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated, time_archived, fork_session_id, fork_boundary)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`
    ).run(
      forkedSession.sessionId,
      'stub-project',
      sourceSession.sessionId,
      forkedSession.sessionId,
      forkedSession.cwd,
      forkedSession.title ?? sourceSession.title ?? 'Stub session',
      forkedSession.version,
      now,
      now,
      sourceSession.sessionId,
      forkBoundaryJson
    )

    const insertChild = db.prepare(
      `INSERT OR REPLACE INTO session_message
        (id, session_id, type, seq, time_created, time_updated, data)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    const copiedUserMessageIds = []
    for (const row of effectiveSourceRows) {
      const copiedId = `${forkPrefix}_${row.seq}`
      insertChild.run(
        copiedId,
        forkedSession.sessionId,
        row.type,
        row.seq,
        row.time_created,
        row.time_updated,
        row.data
      )
      if (row.type === 'user') {
        copiedUserMessageIds.push(copiedId)
      }
    }
    return { copiedUserMessageIds, forkBoundaryJson }
  })
}

export async function syncOpenCode2SessionDeleted(dbPath, sessionId) {
  await withOpenCodeDb(dbPath, (db) => {
    db.prepare('DELETE FROM session_message WHERE session_id = ?').run(sessionId)
    db.prepare('DELETE FROM session_v2 WHERE id = ?').run(sessionId)
  })
}
