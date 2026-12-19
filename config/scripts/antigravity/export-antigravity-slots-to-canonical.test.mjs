import { lstat, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  exportAntigravitySlotsToCanonical,
  parseExportCliArgs
} from './export-antigravity-slots-to-canonical.mjs'

const dirs = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeFixture(prefix) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(root)
  const slotsRoot = join(root, 'agy-sessions')
  const canonicalDir = join(root, 'canonical')
  await mkdir(slotsRoot, { recursive: true })
  await mkdir(canonicalDir, { recursive: true })
  return { root, slotsRoot, canonicalDir }
}

describe('export-antigravity-slots-to-canonical', () => {
  it('exports slot conversations, sidecars, brains, child brains, and annotations without mutating slots, and supports dry-run', async () => {
    const { slotsRoot, canonicalDir } = await makeFixture('orca-agy-downgrade-')
    const slotDir = join(slotsRoot, 'chat-slot-1')
    const convId = 'f4a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const subId = 'a1b2c3d4-6007-4ca0-8b42-e3223c31ac7b'
    await mkdir(join(slotDir, 'conversations'), { recursive: true })
    await mkdir(join(slotDir, 'annotations'), { recursive: true })
    await mkdir(join(slotDir, 'brain', convId, '.system_generated', 'subagents'), {
      recursive: true
    })
    await mkdir(join(slotDir, 'brain', subId), { recursive: true })
    await writeFile(join(slotDir, 'conversations', `${convId}.db`), 'slot-db-v2')
    await writeFile(join(slotDir, 'conversations', `${convId}.db-wal`), 'slot-wal-v2')
    await writeFile(join(slotDir, 'annotations', `${convId}.pbtxt`), 'annotation-v2')
    await writeFile(
      join(slotDir, 'brain', convId, '.system_generated', 'subagents', `${subId}.json`),
      '{}'
    )
    await writeFile(join(slotDir, 'brain', convId, 'plan.md'), 'root-plan')
    await writeFile(join(slotDir, 'brain', subId, 'notes.md'), 'child-note')

    const dry = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      canonicalDir,
      dryRun: true
    })
    expect(dry.exported).toBe(1)
    expect(dry.items).toMatchObject([{ conversationId: convId, status: 'would-export' }])
    await expect(lstat(join(canonicalDir, 'conversations', `${convId}.db`))).rejects.toThrow()

    const actual = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      canonicalDir
    })
    expect(actual.exported).toBe(1)
    expect(actual.overwritten).toBe(0)
    expect(actual.skipped).toBe(0)
    expect(await readFile(join(canonicalDir, 'conversations', `${convId}.db`), 'utf8')).toBe(
      'slot-db-v2'
    )
    expect(await readFile(join(canonicalDir, 'conversations', `${convId}.db-wal`), 'utf8')).toBe(
      'slot-wal-v2'
    )
    expect(await readFile(join(canonicalDir, 'annotations', `${convId}.pbtxt`), 'utf8')).toBe(
      'annotation-v2'
    )
    expect(await readFile(join(canonicalDir, 'brain', convId, 'plan.md'), 'utf8')).toBe('root-plan')
    expect(await readFile(join(canonicalDir, 'brain', subId, 'notes.md'), 'utf8')).toBe(
      'child-note'
    )
    // Source slot remains intact so user can also re-upgrade safely.
    expect(await readFile(join(slotDir, 'conversations', `${convId}.db`), 'utf8')).toBe(
      'slot-db-v2'
    )
  })

  it('refuses to overwrite newer canonical DBs unless --force is set, and clears stale canonical sidecars on overwrite', async () => {
    const { slotsRoot, canonicalDir } = await makeFixture('orca-agy-downgrade-guard-')
    const slotDir = join(slotsRoot, 'chat-slot-2')
    const convId = 'b4a656b3-6007-4ca0-8b42-e3223c31ac7b'
    await mkdir(join(slotDir, 'conversations'), { recursive: true })
    await mkdir(join(canonicalDir, 'conversations'), { recursive: true })
    const slotDb = join(slotDir, 'conversations', `${convId}.db`)
    const canonDb = join(canonicalDir, 'conversations', `${convId}.db`)
    const canonStaleWal = join(canonicalDir, 'conversations', `${convId}.db-wal`)
    await writeFile(slotDb, 'older-slot-db')
    await writeFile(canonDb, 'newer-canonical-db')
    await writeFile(canonStaleWal, 'stale-wal')

    const older = new Date('2026-01-01T00:00:00.000Z')
    const newer = new Date('2026-06-01T00:00:00.000Z')
    await utimes(slotDb, older, older)
    await utimes(canonDb, newer, newer)
    await utimes(canonStaleWal, newer, newer)

    const refused = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      canonicalDir
    })
    expect(refused.exported).toBe(0)
    expect(refused.overwritten).toBe(0)
    expect(refused.skipped).toBe(1)
    expect(refused.items).toMatchObject([
      { conversationId: convId, status: 'skipped-canonical-newer' }
    ])
    expect(await readFile(canonDb, 'utf8')).toBe('newer-canonical-db')

    const forced = await exportAntigravitySlotsToCanonical({
      slotRoots: [slotsRoot],
      canonicalDir,
      force: true
    })
    expect(forced.overwritten).toBe(1)
    expect(forced.items).toMatchObject([{ conversationId: convId, status: 'overwritten' }])
    expect(await readFile(canonDb, 'utf8')).toBe('older-slot-db')
    await expect(lstat(canonStaleWal)).rejects.toThrow()
  })

  it('parses CLI flags cleanly', () => {
    expect(
      parseExportCliArgs([
        '--slots-dir',
        '/tmp/slots',
        '--canonical-dir',
        '/tmp/canon',
        '--conversation-id',
        'conv-1',
        '--dry-run',
        '--force',
        '--json'
      ])
    ).toMatchObject({
      slotRoots: ['/tmp/slots'],
      canonicalDir: '/tmp/canon',
      conversationIds: ['conv-1'],
      dryRun: true,
      force: true,
      json: true
    })
  })
})
