import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { settleAcpSessionMigration } from '../acp/launch/acp-session-store-migration'
import { PRE_SLOT_MIGRATION_BACKUP_DIR } from './antigravity-session-migration-archive'
import {
  antigravityCanonicalAppDataDir,
  antigravitySessionSlotDir,
  prepareAntigravitySessionStore
} from './antigravity-session-store'
import { prepareAntigravityCopySlot } from './antigravity-session-store-hooks'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function makeRoot(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(root)
  const [dataDir, userHome] = [join(root, 'orca-data'), join(root, 'home')]
  const geminiDir = join(userHome, '.gemini')
  return {
    root,
    dataDir,
    userHome,
    geminiDir,
    canonical: antigravityCanonicalAppDataDir(geminiDir, false)
  }
}

describe('antigravity migration safety invariants (#02, #13, #14)', () => {
  it('#02: never rewinds a diverged slot back to canonical when a previous commit left .db.migrating behind', async () => {
    const { dataDir, userHome, geminiDir, canonical } = await makeRoot('orca-agy-no-rewind-')
    const convId = 'f1a656b3-6007-4ca0-8b42-e3223c31ac7b'
    await mkdir(join(canonical, 'conversations'), { recursive: true })
    await mkdir(join(canonical, 'brain', convId), { recursive: true })
    await mkdir(join(canonical, 'annotations'), { recursive: true })
    await writeFile(join(canonical, 'conversations', `${convId}.db`), 'canonical-turn-1')
    await writeFile(join(canonical, 'brain', convId, 'state.txt'), 'brain-turn-1')
    await writeFile(join(canonical, 'annotations', `${convId}.pbtxt`), 'annotation-turn-1')

    const base = {
      dataDirectory: dataDir,
      sessionId: 'chat-diverge',
      geminiDir,
      canonicalAppDataDir: canonical,
      isOrcaOwnedHome: false,
      userHome,
      isGoogleLogin: true,
      clearOverrideAuthState: false,
      resumeNativeId: convId
    }

    // 1. Stage migration into isolated slot; simulate failed commit leaving .db.migrating behind.
    const staged = await prepareAntigravitySessionStore(base)
    expect(staged.commitMigration).toBeDefined()
    const markerPath = join(staged.slotDir, 'conversations', `${convId}.db.migrating`)
    const marker = JSON.parse(await readFile(markerPath, 'utf8'))
    expect(marker).toMatchObject({ version: 1, stage: 'staged' })

    // 2. Live slot advances with a new turn (same byte length to test hash-based divergence on Windows).
    await writeFile(join(staged.slotDir, 'conversations', `${convId}.db`), 'slot-new-turn-02')
    await writeFile(join(staged.slotDir, 'brain', convId, 'turn2.txt'), 'brain-turn-2')

    // 3. Retry resume MUST keep the newer slot DB/brain, clear the stale marker, and NEVER rewind to canonical.
    const retry = await prepareAntigravitySessionStore(base)
    expect(retry.commitMigration).toBeUndefined()
    expect(await readFile(join(retry.slotDir, 'conversations', `${convId}.db`), 'utf8')).toBe(
      'slot-new-turn-02'
    )
    expect(await readFile(join(retry.slotDir, 'brain', convId, 'turn2.txt'), 'utf8')).toBe(
      'brain-turn-2'
    )
    await expect(lstat(markerPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(join(canonical, 'conversations', `${convId}.db`), 'utf8')).toBe(
      'canonical-turn-1'
    )
  })

  it('#02: settleAcpSessionMigration propagates durable commit failure instead of swallowing it', async () => {
    const commitFailure = new Error('EACCES: cannot remove .db.migrating marker')
    const commitSessionMigration = vi.fn(async () => {
      throw commitFailure
    })
    const discardSessionMigration = vi.fn(async () => undefined)
    await expect(
      settleAcpSessionMigration(
        { commitSessionMigration, discardSessionMigration },
        false,
        { kind: 'resume', sessionId: 'conv-1' },
        { sessionId: 'conv-1' },
        () => undefined
      )
    ).rejects.toThrow('cannot remove .db.migrating marker')
    expect(commitSessionMigration).toHaveBeenCalledOnce()
    expect(discardSessionMigration).not.toHaveBeenCalled()

    // Replacement takeover still tolerates best-effort discard errors.
    const failingDiscard = vi.fn(async () => {
      throw new Error('transient discard failure')
    })
    await expect(
      settleAcpSessionMigration(
        { commitSessionMigration, discardSessionMigration: failingDiscard },
        false,
        { kind: 'new', sessionId: 'conv-2' },
        { sessionId: 'conv-1' },
        () => undefined
      )
    ).resolves.toBeUndefined()
    expect(failingDiscard).toHaveBeenCalledOnce()
  })

  it('#13 & #14: stages/commits annotations alongside DB & brain, preserves them across fork/CLI copy, and archives canonical backup on commit', async () => {
    const { dataDir, userHome, geminiDir, canonical } = await makeRoot('orca-agy-annotations-')
    const convId = 'f2a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const childForkId = 'f3a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const cliCopyId = 'f4a656b3-6007-4ca0-8b42-e3223c31ac7b'

    await mkdir(join(canonical, 'conversations'), { recursive: true })
    await mkdir(join(canonical, 'annotations'), { recursive: true })
    await mkdir(join(canonical, 'brain', convId), { recursive: true })
    await writeFile(join(canonical, 'conversations', `${convId}.db`), 'canon-db')
    await writeFile(join(canonical, 'conversations', `${convId}.db-wal`), 'canon-wal')
    await writeFile(join(canonical, 'annotations', `${convId}.pbtxt`), 'step_annotation: "alpha"\n')
    await writeFile(join(canonical, 'brain', convId, 'artifact.md'), 'brain-content')

    const migrated = await prepareAntigravitySessionStore({
      dataDirectory: dataDir,
      sessionId: 'chat-parent',
      geminiDir,
      canonicalAppDataDir: canonical,
      isOrcaOwnedHome: false,
      userHome,
      isGoogleLogin: true,
      clearOverrideAuthState: false,
      resumeNativeId: convId
    })
    expect(await readFile(join(migrated.slotDir, 'annotations', `${convId}.pbtxt`), 'utf8')).toBe(
      'step_annotation: "alpha"\n'
    )

    await migrated.commitMigration!()

    // Active canonical files are removed from conversations/annotations/brain,
    // and archived safely under pre-slot-migration-backup/<convId>/.
    await expect(lstat(join(canonical, 'conversations', `${convId}.db`))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    await expect(lstat(join(canonical, 'annotations', `${convId}.pbtxt`))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    await expect(lstat(join(canonical, 'brain', convId))).rejects.toMatchObject({ code: 'ENOENT' })
    const backupDir = join(canonical, PRE_SLOT_MIGRATION_BACKUP_DIR, convId)
    expect(await readFile(join(backupDir, 'conversations', `${convId}.db`), 'utf8')).toBe(
      'canon-db'
    )
    expect(await readFile(join(backupDir, 'conversations', `${convId}.db-wal`), 'utf8')).toBe(
      'canon-wal'
    )
    expect(await readFile(join(backupDir, 'annotations', `${convId}.pbtxt`), 'utf8')).toBe(
      'step_annotation: "alpha"\n'
    )
    expect(await readFile(join(backupDir, 'brain', convId, 'artifact.md'), 'utf8')).toBe(
      'brain-content'
    )

    // Forking from an already-isolated slot stages parent's annotation, keeps forked annotation, and removes parent's copy.
    const forkSlot = await prepareAntigravityCopySlot({
      dataDirectory: dataDir,
      sourceSessionId: 'chat-parent',
      targetSessionId: 'chat-fork',
      providerSessionId: convId,
      geminiDir,
      isOrcaOwnedHome: false,
      userHome,
      isGoogleLogin: true,
      clearOverrideAuthState: false
    })
    expect(await readFile(join(forkSlot.slotDir, 'annotations', `${convId}.pbtxt`), 'utf8')).toBe(
      'step_annotation: "alpha"\n'
    )
    await writeFile(join(forkSlot.slotDir, 'conversations', `${childForkId}.db`), 'fork-db')
    await writeFile(
      join(forkSlot.slotDir, 'annotations', `${childForkId}.pbtxt`),
      'step_annotation: "forked"\n'
    )
    await forkSlot.finalize(childForkId)
    await forkSlot.cleanup()
    await expect(
      lstat(join(forkSlot.slotDir, 'annotations', `${convId}.pbtxt`))
    ).rejects.toMatchObject({ code: 'ENOENT' })
    expect(
      await readFile(join(forkSlot.slotDir, 'annotations', `${childForkId}.pbtxt`), 'utf8')
    ).toBe('step_annotation: "forked"\n')

    // Temporary copy slot (CLI copy) transfers annotations/<copiedSessionId>.pbtxt to canonical on finalize.
    const cliSlot = await prepareAntigravityCopySlot({
      dataDirectory: dataDir,
      sourceSessionId: 'chat-parent',
      providerSessionId: convId,
      geminiDir,
      isOrcaOwnedHome: false,
      userHome,
      isGoogleLogin: true,
      clearOverrideAuthState: false
    })
    expect(await readFile(join(cliSlot.slotDir, 'annotations', `${convId}.pbtxt`), 'utf8')).toBe(
      'step_annotation: "alpha"\n'
    )
    await writeFile(join(cliSlot.slotDir, 'conversations', `${cliCopyId}.db`), 'cli-db')
    await writeFile(
      join(cliSlot.slotDir, 'annotations', `${cliCopyId}.pbtxt`),
      'step_annotation: "cli-copy"\n'
    )
    await cliSlot.finalize(cliCopyId)
    await cliSlot.cleanup()
    expect(await readFile(join(canonical, 'annotations', `${cliCopyId}.pbtxt`), 'utf8')).toBe(
      'step_annotation: "cli-copy"\n'
    )

    // Pre-fix already-migrated slot whose annotation was stranded in canonical recovers it on fork.
    const strandedConv = 'f5a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const strandedSlot = antigravitySessionSlotDir(dataDir, 'chat-stranded')
    await mkdir(join(strandedSlot, 'conversations'), { recursive: true })
    await writeFile(join(strandedSlot, 'conversations', `${strandedConv}.db`), 'isolated-db')
    await writeFile(
      join(canonical, 'annotations', `${strandedConv}.pbtxt`),
      'step_annotation: "stranded"\n'
    )
    const recoveredFork = await prepareAntigravityCopySlot({
      dataDirectory: dataDir,
      sourceSessionId: 'chat-stranded',
      targetSessionId: 'chat-stranded-fork',
      providerSessionId: strandedConv,
      geminiDir,
      isOrcaOwnedHome: false,
      userHome,
      isGoogleLogin: true,
      clearOverrideAuthState: false
    })
    expect(
      await readFile(join(recoveredFork.slotDir, 'annotations', `${strandedConv}.pbtxt`), 'utf8')
    ).toBe('step_annotation: "stranded"\n')
    await recoveredFork.cleanup()
  })
})
