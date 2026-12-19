import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import SyncDatabase from '../sqlite/sync-database'
import { forkAntigravityAtCheckpoint } from './antigravity-checkpoint-fork-client'
import { AntigravityForkBoundaryError } from './antigravity-checkpoint-fork-contract'
import { executeAntigravityCheckpointFork } from './antigravity-checkpoint-fork-store'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(
    tempDirs
      .splice(0)
      .map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined))
  )
})

function encodeVarint(value: number): number[] {
  const bytes: number[] = []
  let v = BigInt(value)
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n))
    v >>= 7n
  }
  bytes.push(Number(v))
  return bytes
}

function encodeVarintField(field: number, value: number): number[] {
  return [...encodeVarint((field << 3) | 0), ...encodeVarint(value)]
}

function encodeBytesField(field: number, payload: Uint8Array | number[]): number[] {
  const bytes = Array.from(payload)
  return [...encodeVarint((field << 3) | 2), ...encodeVarint(bytes.length), ...bytes]
}

function encodeStringField(field: number, value: string): number[] {
  return encodeBytesField(field, Buffer.from(value, 'utf8'))
}

function makeGenBlob(steps: number[], turnId: string): Uint8Array {
  return Uint8Array.from([
    ...encodeBytesField(2, steps.flatMap(encodeVarint)),
    ...encodeStringField(4, turnId)
  ])
}

function makeExecBlob(lastStepIdx: number, turnId: string): Uint8Array {
  return Uint8Array.from([...encodeVarintField(3, lastStepIdx), ...encodeStringField(9, turnId)])
}

function makePlannerPayload(text: string, withToolCall = false): Uint8Array {
  return Uint8Array.from([
    ...encodeVarintField(1, 15),
    ...encodeVarintField(4, 3),
    ...encodeBytesField(20, [
      ...encodeStringField(1, text),
      ...(withToolCall ? encodeBytesField(7, encodeStringField(2, 'run_command')) : [])
    ])
  ])
}

function createSchema(db: SyncDatabase): void {
  db.exec(`
    CREATE TABLE trajectory_meta (
      trajectory_id text PRIMARY KEY,
      cascade_id text,
      trajectory_type integer,
      source integer
    );
    CREATE TABLE steps (
      idx integer PRIMARY KEY,
      step_type integer NOT NULL DEFAULT 0,
      status integer NOT NULL DEFAULT 0,
      has_subtrajectory numeric NOT NULL DEFAULT false,
      metadata blob,
      error_details blob,
      permissions blob,
      task_details blob,
      render_info blob,
      step_payload blob,
      step_format integer NOT NULL DEFAULT 0
    );
    CREATE INDEX idx_steps_status ON steps(status);
    CREATE INDEX idx_steps_step_type ON steps(step_type);
    CREATE TABLE gen_metadata (
      idx integer PRIMARY KEY,
      data blob,
      size integer NOT NULL DEFAULT 0
    );
    CREATE TABLE executor_metadata (
      idx integer PRIMARY KEY,
      data blob
    );
    CREATE TABLE parent_references (
      idx integer PRIMARY KEY,
      data blob
    );
    CREATE TABLE trajectory_metadata_blob (
      id text PRIMARY KEY DEFAULT "main",
      data blob
    );
    CREATE TABLE battle_mode_infos (
      idx integer PRIMARY KEY,
      data blob
    );
  `)
}

async function seedFixtureStore(options?: { keepWalWriterOpen?: boolean }) {
  const appDataDir = await mkdtemp(join(tmpdir(), 'orca-agy-fork-store-'))
  tempDirs.push(appDataDir)
  const srcId = '11111111-1111-1111-1111-111111111111'
  await mkdir(join(appDataDir, 'conversations'), { recursive: true })
  await mkdir(join(appDataDir, 'annotations'), { recursive: true })
  const brainDir = join(appDataDir, 'brain', srcId)
  await mkdir(join(brainDir, '.system_generated', 'steps', '1'), { recursive: true })
  await mkdir(join(brainDir, '.system_generated', 'steps', '4'), { recursive: true })
  await mkdir(join(brainDir, '.system_generated', 'steps', '7'), { recursive: true })
  await mkdir(join(brainDir, '.system_generated', 'logs', 'chunks'), { recursive: true })
  await mkdir(join(brainDir, '.system_generated', 'tasks'), { recursive: true })
  await mkdir(join(brainDir, '.system_generated', 'messages'), { recursive: true })
  await mkdir(join(brainDir, '.system_generated', 'subagents'), { recursive: true })
  await mkdir(join(brainDir, '.system_generated', 'swarm'), { recursive: true })
  await mkdir(join(brainDir, 'scratch'), { recursive: true })
  await mkdir(join(brainDir, '.user_uploaded'), { recursive: true })

  await writeFile(join(appDataDir, 'annotations', `${srcId}.pbtxt`), 'title: "Demo Chat"\n')
  await writeFile(join(brainDir, 'plan.md'), '# Original Artifact\n')
  await writeFile(join(brainDir, 'scratch', 'note.txt'), 'scratch-content')
  await writeFile(join(brainDir, '.user_uploaded', 'img.bin'), 'img-bytes')
  await writeFile(join(brainDir, '.system_generated', 'steps', '1', 'output.txt'), 'step-1-out')
  await writeFile(join(brainDir, '.system_generated', 'steps', '4', 'output.txt'), 'step-4-out')
  await writeFile(join(brainDir, '.system_generated', 'steps', '7', 'output.txt'), 'step-7-out')
  await writeFile(
    join(brainDir, '.system_generated', 'logs', 'chunks', 'c1.jsonl'),
    '{"step_index":7}\n'
  )
  await writeFile(join(brainDir, '.system_generated', 'tasks', 'bg.json'), '{"running":true}')
  await writeFile(join(brainDir, '.system_generated', 'messages', 'm.json'), '{"msg":1}')
  await writeFile(join(brainDir, '.system_generated', 'subagents', 's.json'), '{"sub":1}')
  await writeFile(join(brainDir, '.system_generated', 'swarm', 'members.json'), '{"members":[]}')

  const transcriptLines = `${[
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\nhi\n</USER_REQUEST>'
    }),
    JSON.stringify({
      step_index: 1,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'calling tool',
      tool_calls: [{ name: 'run' }]
    }),
    JSON.stringify({ step_index: 2, source: 'SYSTEM', type: 'GENERIC', content: 'tool result' }),
    JSON.stringify({
      step_index: 3,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'turn 1 answer'
    }),
    JSON.stringify({
      step_index: 4,
      source: 'SYSTEM',
      type: 'CHECKPOINT',
      content: '/compact summary'
    }),
    JSON.stringify({
      step_index: 5,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\nsecond\n</USER_REQUEST>'
    }),
    JSON.stringify({
      step_index: 6,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'turn 2 answer'
    }),
    JSON.stringify({
      step_index: 7,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\nthird\n</USER_REQUEST>'
    }),
    JSON.stringify({
      step_index: 8,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      content: 'turn 3 answer'
    })
  ].join('\n')}\n`
  await writeFile(join(brainDir, '.system_generated', 'logs', 'transcript.jsonl'), transcriptLines)
  await writeFile(
    join(brainDir, '.system_generated', 'logs', 'transcript_full.jsonl'),
    transcriptLines
  )

  const dbPath = join(appDataDir, 'conversations', `${srcId}.db`)
  const db = new SyncDatabase(dbPath)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA user_version = 1;')
  createSchema(db)
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, ?, ?)').run('orig-traj-id', srcId, 4, 17)
  const insertStep = db.prepare(
    'INSERT INTO steps (idx, step_type, status, step_payload) VALUES (?, ?, ?, ?)'
  )
  insertStep.run(0, 14, 3, Buffer.from('u0'))
  insertStep.run(1, 15, 3, makePlannerPayload('calling tool', true))
  insertStep.run(2, 132, 3, Buffer.from('tool-res'))
  insertStep.run(3, 15, 3, makePlannerPayload('turn 1 answer', false))
  insertStep.run(4, 27, 3, Buffer.from('compact-step'))
  insertStep.run(5, 14, 3, Buffer.from('u1'))
  insertStep.run(6, 15, 3, makePlannerPayload('turn 2 answer', false))

  db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(0, makeGenBlob([1, 2], 'turn-1'), 10)
  db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(1, makeGenBlob([3], 'turn-1'), 10)
  db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(2, makeGenBlob([6], 'turn-2'), 10)
  db.prepare('INSERT INTO executor_metadata VALUES (?, ?)').run(0, makeExecBlob(3, 'turn-1'))
  db.prepare('INSERT INTO executor_metadata VALUES (?, ?)').run(1, makeExecBlob(6, 'turn-2'))
  db.prepare('INSERT INTO parent_references VALUES (?, ?)').run(0, Buffer.from('parent-ref'))
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run(
    'main',
    Uint8Array.from([...encodeStringField(1, 'ws'), ...encodeStringField(6, srcId)])
  )
  db.prepare('INSERT INTO battle_mode_infos VALUES (?, ?)').run(0, Buffer.from('battle'))

  // Checkpoint base rows, then add uncheckpointed WAL frames (steps 7, 8) while keeping writer open.
  db.pragma('wal_checkpoint(TRUNCATE)')
  db.exec('PRAGMA wal_autocheckpoint = 0;')
  insertStep.run(7, 14, 3, Buffer.from('u2'))
  insertStep.run(8, 15, 3, makePlannerPayload('turn 3 answer', false))
  db.prepare('INSERT INTO gen_metadata VALUES (?, ?, ?)').run(3, makeGenBlob([8], 'turn-3'), 10)
  db.prepare('INSERT INTO executor_metadata VALUES (?, ?)').run(2, makeExecBlob(8, 'turn-3'))

  if (!options?.keepWalWriterOpen) {
    db.close()
    return { appDataDir, srcId, dbPath, closeWriter: () => {} }
  }
  return { appDataDir, srcId, dbPath, closeWriter: () => db.close() }
}

describe('executeAntigravityCheckpointFork', () => {
  it('reads uncheckpointed WAL frames safely, truncates before /compact, hardlinks steps, prunes runtime dirs, and isolates artifacts', async () => {
    const fixture = await seedFixtureStore({ keepWalWriterOpen: true })
    const newId = randomUUID()
    try {
      const result = await executeAntigravityCheckpointFork({
        appDataDir: fixture.appDataDir,
        sourceSessionId: fixture.srcId,
        newSessionId: newId,
        cutStepIdx: 3
      })
      expect(result).toEqual({
        ok: true,
        newSessionId: newId,
        cutStepIdx: 3,
        stepCount: 4,
        copiedGenMetadata: 2,
        copiedExecutorMetadata: 1
      })

      const forkedDb = new SyncDatabase(join(fixture.appDataDir, 'conversations', `${newId}.db`), {
        readonly: true
      })
      try {
        expect(forkedDb.pragma('quick_check', { simple: true })).toBe('ok')
        expect(forkedDb.pragma('user_version', { simple: true })).toBe(1)
        const meta = forkedDb.prepare('SELECT * FROM trajectory_meta').all()
        expect(meta).toHaveLength(1)
        expect(meta[0]?.cascade_id).toBe(newId)
        expect(meta[0]?.trajectory_id).not.toBe('orig-traj-id')
        expect(
          forkedDb
            .prepare('SELECT idx FROM steps ORDER BY idx')
            .all()
            .map((r) => r.idx)
        ).toEqual([0, 1, 2, 3])
        expect(forkedDb.prepare('SELECT COUNT(*) AS c FROM parent_references').get()?.c).toBe(0)
        expect(forkedDb.prepare('SELECT COUNT(*) AS c FROM gen_metadata').get()?.c).toBe(2)
        expect(forkedDb.prepare('SELECT COUNT(*) AS c FROM executor_metadata').get()?.c).toBe(1)
        const metaBlobRow = forkedDb
          .prepare('SELECT data FROM trajectory_metadata_blob WHERE id = ?')
          .get('main')
        expect(metaBlobRow?.data).toEqual(
          Uint8Array.from([...encodeStringField(1, 'ws'), ...encodeStringField(6, newId)])
        )
        expect(forkedDb.prepare('SELECT COUNT(*) AS c FROM battle_mode_infos').get()?.c).toBe(1)
      } finally {
        forkedDb.close()
      }

      // Annotation copied.
      expect(
        await readFile(join(fixture.appDataDir, 'annotations', `${newId}.pbtxt`), 'utf8')
      ).toContain('Demo Chat')

      // Brain pruning: step 1 kept (hardlinked when supported), steps 4 & 7 excluded.
      const forkedBrain = join(fixture.appDataDir, 'brain', newId)
      const stepDirs = await readdir(join(forkedBrain, '.system_generated', 'steps'))
      expect(stepDirs).toEqual(['1'])
      const srcStepStat = await stat(
        join(
          fixture.appDataDir,
          'brain',
          fixture.srcId,
          '.system_generated',
          'steps',
          '1',
          'output.txt'
        )
      )
      const dstStepStat = await stat(
        join(forkedBrain, '.system_generated', 'steps', '1', 'output.txt')
      )
      expect(dstStepStat.ino).toBe(srcStepStat.ino)

      // Transcript truncated to step_index <= 3 (excludes /compact at step 4 and turns 2 & 3).
      const transcriptStepIndices = (
        await readFile(join(forkedBrain, '.system_generated', 'logs', 'transcript.jsonl'), 'utf8')
      )
        .trim()
        .split('\n')
        .map((line) => {
          const parsed: unknown = JSON.parse(line)
          return typeof parsed === 'object' && parsed !== null && 'step_index' in parsed
            ? parsed.step_index
            : null
        })
      expect(transcriptStepIndices).toEqual([0, 1, 2, 3])

      // Runtime dirs & chunks skipped.
      const sysEntries = await readdir(join(forkedBrain, '.system_generated'))
      expect(sysEntries.sort()).toEqual(['logs', 'steps'])
      const logEntries = await readdir(join(forkedBrain, '.system_generated', 'logs'))
      expect(logEntries.sort()).toEqual(['transcript.jsonl', 'transcript_full.jsonl'])

      // Top-level artifacts, scratch, and .user_uploaded are write-isolated copies (different inode).
      const srcArtifact = await stat(join(fixture.appDataDir, 'brain', fixture.srcId, 'plan.md'))
      const dstArtifact = await stat(join(forkedBrain, 'plan.md'))
      expect(dstArtifact.ino).not.toBe(srcArtifact.ino)
      expect(await readFile(join(forkedBrain, 'scratch', 'note.txt'), 'utf8')).toBe(
        'scratch-content'
      )
      expect(await readFile(join(forkedBrain, '.user_uploaded', 'img.bin'), 'utf8')).toBe(
        'img-bytes'
      )
    } finally {
      fixture.closeWriter()
    }
  })

  it('retains /compact step when cutoff is after compaction and includes uncheckpointed WAL steps', async () => {
    const fixture = await seedFixtureStore({ keepWalWriterOpen: true })
    const newId = randomUUID()
    try {
      // Cutoff at step 6 (after /compact at step 4), while steps 7-8 live in uncheckpointed WAL.
      const afterCompact = await executeAntigravityCheckpointFork({
        appDataDir: fixture.appDataDir,
        sourceSessionId: fixture.srcId,
        newSessionId: newId,
        cutStepIdx: 6
      })
      expect(afterCompact).toMatchObject({ ok: true, stepCount: 7, cutStepIdx: 6 })
      const db = new SyncDatabase(join(fixture.appDataDir, 'conversations', `${newId}.db`), {
        readonly: true
      })
      try {
        expect(
          db
            .prepare('SELECT idx FROM steps ORDER BY idx')
            .all()
            .map((r) => r.idx)
        ).toEqual([0, 1, 2, 3, 4, 5, 6])
      } finally {
        db.close()
      }

      // Cutoff at step 8 proves uncheckpointed WAL frames were read cleanly without touching source.
      const walTipId = randomUUID()
      const atWalTip = await executeAntigravityCheckpointFork({
        appDataDir: fixture.appDataDir,
        sourceSessionId: fixture.srcId,
        newSessionId: walTipId,
        cutStepIdx: 8
      })
      expect(atWalTip).toMatchObject({
        ok: true,
        stepCount: 9,
        copiedGenMetadata: 4,
        copiedExecutorMetadata: 3
      })
    } finally {
      fixture.closeWriter()
    }
  })

  it('rejects unclosed tool-call steps and leaves zero orphan files on failure', async () => {
    const fixture = await seedFixtureStore()
    const newId = randomUUID()
    // Step 1 is PLANNER_RESPONSE with tool_calls (and followed by step 2 GENERIC tool result).
    const res = await executeAntigravityCheckpointFork({
      appDataDir: fixture.appDataDir,
      sourceSessionId: fixture.srcId,
      newSessionId: newId,
      cutStepIdx: 1
    })
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.code).toBe('boundary_invalid')
    }
    const convFiles = await readdir(join(fixture.appDataDir, 'conversations'))
    expect(convFiles.every((f) => f.startsWith(`${fixture.srcId}.db`))).toBe(true)
    expect(await readdir(join(fixture.appDataDir, 'brain'))).toEqual([fixture.srcId])
    expect(await readdir(join(fixture.appDataDir, 'annotations'))).toEqual([
      `${fixture.srcId}.pbtxt`
    ])
  })

  it('rejects incompatible schema and encrypted/non-SQLite files with schema_unsupported and zero residue', async () => {
    const appDataDir = await mkdtemp(join(tmpdir(), 'orca-agy-fork-schema-'))
    tempDirs.push(appDataDir)
    const badSchemaId = '22222222-2222-2222-2222-222222222222'
    const encryptedId = '33333333-3333-3333-3333-333333333333'
    await mkdir(join(appDataDir, 'conversations'), { recursive: true })

    const db = new SyncDatabase(join(appDataDir, 'conversations', `${badSchemaId}.db`))
    db.exec('CREATE TABLE steps (idx integer PRIMARY KEY);')
    db.close()

    await writeFile(
      join(appDataDir, 'conversations', `${encryptedId}.db`),
      Buffer.from('not-a-sqlite-database-header-encrypted-payload')
    )

    const r1 = await executeAntigravityCheckpointFork({
      appDataDir,
      sourceSessionId: badSchemaId,
      newSessionId: randomUUID(),
      cutStepIdx: 0
    })
    expect(r1).toMatchObject({ ok: false, code: 'schema_unsupported' })

    const r2 = await executeAntigravityCheckpointFork({
      appDataDir,
      sourceSessionId: encryptedId,
      newSessionId: randomUUID(),
      cutStepIdx: 0
    })
    expect(r2).toMatchObject({ ok: false, code: 'schema_unsupported' })

    expect((await readdir(join(appDataDir, 'conversations'))).sort()).toEqual([
      `${badSchemaId}.db`,
      `${encryptedId}.db`
    ])
  })

  it('rejects non-monotonic prefix rows with boundary_invalid, unknown non-empty tables & malformed metadata with schema_unsupported, and skips partial trailing JSONL lines', async () => {
    const fixture = await seedFixtureStore()
    // Append a partial/corrupted trailing line before step 4 (must be skipped, not copied).
    const transcriptFile = join(
      fixture.appDataDir,
      'brain',
      fixture.srcId,
      '.system_generated',
      'logs',
      'transcript.jsonl'
    )
    const origTranscript = await readFile(transcriptFile, 'utf8')
    await writeFile(transcriptFile, `${origTranscript}{"step_index":3,"partial":true`, 'utf8')

    // Valid fork with partial trailing line skips the broken line cleanly.
    const cleanId = randomUUID()
    const cleanRes = await executeAntigravityCheckpointFork({
      appDataDir: fixture.appDataDir,
      sourceSessionId: fixture.srcId,
      newSessionId: cleanId,
      cutStepIdx: 3
    })
    expect(cleanRes.ok).toBe(true)
    const forkedLines = (
      await readFile(
        join(fixture.appDataDir, 'brain', cleanId, '.system_generated', 'logs', 'transcript.jsonl'),
        'utf8'
      )
    )
      .trim()
      .split('\n')
    expect(forkedLines.every((line) => JSON.parse(line))).toBe(true)
    expect(forkedLines).toHaveLength(4)

    // Non-monotonic gen_metadata row inside prefix rejects with boundary_invalid (not schema_unsupported).
    const db = new SyncDatabase(fixture.dbPath)
    db.prepare('UPDATE gen_metadata SET data = ? WHERE idx = 0').run(makeGenBlob([1, 7], 'turn-1'))
    db.close()
    const nonMonotonic = await executeAntigravityCheckpointFork({
      appDataDir: fixture.appDataDir,
      sourceSessionId: fixture.srcId,
      newSessionId: randomUUID(),
      cutStepIdx: 3
    })
    expect(nonMonotonic).toMatchObject({ ok: false, code: 'boundary_invalid' })

    // Malformed trajectory_metadata_blob fails closed with schema_unsupported.
    const fixture2 = await seedFixtureStore()
    const db2 = new SyncDatabase(fixture2.dbPath)
    db2
      .prepare("UPDATE trajectory_metadata_blob SET data = ? WHERE id = 'main'")
      .run(Uint8Array.from([0xff, 0xff, 0xff]))
    db2.close()
    expect(
      await executeAntigravityCheckpointFork({
        appDataDir: fixture2.appDataDir,
        sourceSessionId: fixture2.srcId,
        newSessionId: randomUUID(),
        cutStepIdx: 3
      })
    ).toMatchObject({ ok: false, code: 'schema_unsupported' })

    // Unknown non-empty future table fails closed with schema_unsupported.
    const fixture3 = await seedFixtureStore()
    const db3 = new SyncDatabase(fixture3.dbPath)
    db3.exec(
      'CREATE TABLE future_state (id integer PRIMARY KEY); INSERT INTO future_state VALUES (1);'
    )
    db3.close()
    expect(
      await executeAntigravityCheckpointFork({
        appDataDir: fixture3.appDataDir,
        sourceSessionId: fixture3.srcId,
        newSessionId: randomUUID(),
        cutStepIdx: 3
      })
    ).toMatchObject({ ok: false, code: 'schema_unsupported' })
  })

  it('refuses session ID collisions without deleting existing conversations and sweeps temp/orphan files after worker_unavailable', async () => {
    const fixture = await seedFixtureStore()

    // Collision with sourceSessionId must fail immediately and leave source intact.
    await expect(
      forkAntigravityAtCheckpoint({
        appDataDir: fixture.appDataDir,
        sourceSessionId: fixture.srcId,
        newSessionId: fixture.srcId,
        cutStepIdx: 3
      })
    ).rejects.toThrow(AntigravityForkBoundaryError)
    expect((await stat(fixture.dbPath)).isFile()).toBe(true)

    // Collision with another pre-existing target conversation must return target_exists and preserve it.
    const existingId = '99999999-9999-4999-8999-999999999999'
    const existingDb = join(fixture.appDataDir, 'conversations', `${existingId}.db`)
    await writeFile(existingDb, 'do-not-delete')
    const collided = await executeAntigravityCheckpointFork({
      appDataDir: fixture.appDataDir,
      sourceSessionId: fixture.srcId,
      newSessionId: existingId,
      cutStepIdx: 3
    })
    expect(collided).toMatchObject({ ok: false, code: 'target_exists' })
    await expect(
      forkAntigravityAtCheckpoint(
        {
          appDataDir: fixture.appDataDir,
          sourceSessionId: fixture.srcId,
          newSessionId: existingId,
          cutStepIdx: 3
        },
        {
          runWorker: async () => collided,
          waitForWorkerRetired: async () => {}
        }
      )
    ).rejects.toThrow(AntigravityForkBoundaryError)
    expect(await readFile(existingDb, 'utf8')).toBe('do-not-delete')

    // On worker_unavailable (timeout/crash), wait for worker retirement then sweep both temp and final files.
    const orphanId = randomUUID()
    const tempDb = join(fixture.appDataDir, 'conversations', `.orca-fork-${orphanId}-deadbeef.db`)
    const tempBrain = join(fixture.appDataDir, 'brain', `.orca-fork-${orphanId}-deadbeef`)
    const tempAnn = join(fixture.appDataDir, 'annotations', `.orca-fork-${orphanId}-deadbeef.pbtxt`)
    const committedBrain = join(fixture.appDataDir, 'brain', orphanId)
    await writeFile(tempDb, 'partial-db')
    await mkdir(tempBrain, { recursive: true })
    await writeFile(join(tempBrain, 'plan.md'), 'partial-brain')
    await writeFile(tempAnn, 'partial-ann')
    await mkdir(committedBrain, { recursive: true })

    let retiredBeforeCleanup = false
    await expect(
      forkAntigravityAtCheckpoint(
        {
          appDataDir: fixture.appDataDir,
          sourceSessionId: fixture.srcId,
          newSessionId: orphanId,
          cutStepIdx: 3
        },
        {
          runWorker: async () => ({
            ok: false,
            code: 'worker_unavailable',
            message: 'Foreign SQLite reader antigravityCheckpointFork timed out'
          }),
          waitForWorkerRetired: async () => {
            // Confirm orphan temp files are still present until retired() resolves.
            const files = await readdir(join(fixture.appDataDir, 'conversations'))
            retiredBeforeCleanup = files.includes(`.orca-fork-${orphanId}-deadbeef.db`)
          }
        }
      )
    ).rejects.toThrow(/timed out/)

    expect(retiredBeforeCleanup).toBe(true)
    expect(await readdir(join(fixture.appDataDir, 'conversations'))).toEqual([
      `${fixture.srcId}.db`,
      `${existingId}.db`
    ])
    expect(await readdir(join(fixture.appDataDir, 'brain'))).toEqual([fixture.srcId])
    expect(await readdir(join(fixture.appDataDir, 'annotations'))).toEqual([
      `${fixture.srcId}.pbtxt`
    ])
  })
})
