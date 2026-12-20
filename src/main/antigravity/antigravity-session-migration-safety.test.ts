import type * as FsPromises from 'node:fs/promises'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const fsFaults = vi.hoisted(() => ({
  failCopyFilePaths: new Set<string>(),
  failReaddirPaths: new Set<string>(),
  failRmPaths: new Set<string>()
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  const copyFile: typeof actual.copyFile = async (src, dest, mode) => {
    if (fsFaults.failCopyFilePaths.has(resolve(String(src)))) {
      const err = new Error(`EACCES: permission denied, copyfile '${String(src)}'`)
      Object.assign(err, { code: 'EACCES' })
      throw err
    }
    return actual.copyFile(src, dest, mode)
  }
  const mockedReaddir = async (...args: Parameters<typeof actual.readdir>) => {
    if (fsFaults.failReaddirPaths.has(resolve(String(args[0])))) {
      const err = new Error(`EACCES: permission denied, scandir '${String(args[0])}'`)
      Object.assign(err, { code: 'EACCES' })
      throw err
    }
    return actual.readdir(...args)
  }
  const mockedRm: typeof actual.rm = async (targetPath, options) => {
    if (fsFaults.failRmPaths.has(resolve(String(targetPath)))) {
      const err = new Error(`EACCES: permission denied, unlink '${String(targetPath)}'`)
      Object.assign(err, { code: 'EACCES' })
      throw err
    }
    return actual.rm(targetPath, options)
  }
  return {
    ...actual,
    default: { ...actual, copyFile, readdir: mockedReaddir, rm: mockedRm },
    copyFile,
    readdir: mockedReaddir,
    rm: mockedRm
  }
})
import Database from '../sqlite/sync-database'
import { settleAcpSessionMigration } from '../acp/launch/acp-session-store-migration'
import { stageAntigravitySessionMigration } from './antigravity-session-migration'
import { PRE_SLOT_MIGRATION_BACKUP_DIR } from './antigravity-session-migration-archive'
import { classifyStagedAntigravitySlot } from './antigravity-session-migration-classifier'
import { sweepStaleAntigravityMigrations } from './antigravity-session-migration-files'
import {
  antigravityCanonicalAppDataDir,
  antigravitySessionSlotDir,
  prepareAntigravitySessionStore
} from './antigravity-session-store'
import { prepareAntigravityCopySlot } from './antigravity-session-store-hooks'
import {
  ANTIGRAVITY_DOWNGRADE_HANDOFFS_DIR,
  ANTIGRAVITY_MIGRATION_QUARANTINE_DIR,
  antigravityDowngradeHandoffPath
} from './antigravity-slot-handoff-manifest'
import { ANTIGRAVITY_SLOT_ORIGIN_FILE } from './antigravity-slot-origin-manifest'
import { exportAntigravitySlotsToCanonical } from '../../../config/scripts/antigravity/export-antigravity-slots-to-canonical.mjs'

const dirs: string[] = []
afterEach(async () => {
  fsFaults.failCopyFilePaths.clear()
  fsFaults.failReaddirPaths.clear()
  fsFaults.failRmPaths.clear()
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

  it('#02: classifies unreadable/malformed/incomplete markers as unknown (quarantining & refusing overwrite/sweep) and detects child-brain-only progress', async () => {
    const { dataDir, userHome, geminiDir, canonical } = await makeRoot('orca-agy-r2-02-')
    const convChild = 'a1a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const subId = 'a2a656b3-6007-4ca0-8b42-e3223c31ac7b'
    await mkdir(join(canonical, 'conversations'), { recursive: true })
    await mkdir(join(canonical, 'brain', convChild, '.system_generated', 'subagents'), {
      recursive: true
    })
    await mkdir(join(canonical, 'brain', subId), { recursive: true })
    await writeFile(join(canonical, 'conversations', `${convChild}.db`), 'canon-child-db')
    await writeFile(
      join(canonical, 'brain', convChild, '.system_generated', 'subagents', `${subId}.json`),
      '{}'
    )
    await writeFile(join(canonical, 'brain', subId, 'child.txt'), 'child-v1')

    const base = {
      dataDirectory: dataDir,
      sessionId: 'chat-child-progress',
      geminiDir,
      canonicalAppDataDir: canonical,
      isOrcaOwnedHome: false,
      userHome,
      isGoogleLogin: true,
      clearOverrideAuthState: false,
      resumeNativeId: convChild
    }

    // 1. Stage migration -> modify ONLY the sibling child brain (leaving DB and parent brain identical).
    const staged = await prepareAntigravitySessionStore(base)
    await writeFile(join(staged.slotDir, 'brain', subId, 'child.txt'), 'child-v2-progress')
    const childStatus = await classifyStagedAntigravitySlot(staged.slotDir, convChild)
    expect(childStatus.state).toBe('changed')

    // Retry must detect child-brain-only divergence, clear stale marker, and NEVER overwrite child.txt!
    const retry = await prepareAntigravitySessionStore(base)
    expect(retry.commitMigration).toBeUndefined()
    expect(await readFile(join(staged.slotDir, 'brain', subId, 'child.txt'), 'utf8')).toBe(
      'child-v2-progress'
    )

    // 2. Malformed marker & incomplete `stage: 'staging'` marker classify as `unknown`, quarantine, and refuse overwrite/sweep!
    const convUnknown = 'a3a656b3-6007-4ca0-8b42-e3223c31ac7b'
    await writeFile(join(canonical, 'conversations', `${convUnknown}.db`), 'canon-unknown-db')
    const unknownSlot = antigravitySessionSlotDir(dataDir, 'chat-unknown')
    await mkdir(join(unknownSlot, 'conversations'), { recursive: true })
    await writeFile(join(unknownSlot, 'conversations', `${convUnknown}.db`), 'precious-slot-bytes')
    await writeFile(
      join(unknownSlot, 'conversations', `${convUnknown}.db.migrating`),
      '{malformed-json'
    )

    expect((await classifyStagedAntigravitySlot(unknownSlot, convUnknown)).state).toBe('unknown')
    await expect(
      prepareAntigravitySessionStore({
        ...base,
        sessionId: 'chat-unknown',
        resumeNativeId: convUnknown
      })
    ).rejects.toThrow(/unknown/i)
    expect(await readFile(join(unknownSlot, 'conversations', `${convUnknown}.db`), 'utf8')).toBe(
      'precious-slot-bytes'
    )
    expect(
      (await readdir(join(unknownSlot, ANTIGRAVITY_MIGRATION_QUARANTINE_DIR))).length
    ).toBeGreaterThanOrEqual(1)

    // Sweep must NOT delete unknown/incomplete-staging copies either.
    await writeFile(
      join(unknownSlot, 'conversations', `${convUnknown}.db.migrating`),
      JSON.stringify({ version: 1, stage: 'staging' })
    )
    const incompleteStatus = await classifyStagedAntigravitySlot(unknownSlot, convUnknown)
    expect(incompleteStatus).toMatchObject({ state: 'unknown', incompleteStaging: true })
    await sweepStaleAntigravityMigrations(canonical, unknownSlot, 'other-conv')
    expect(await readFile(join(unknownSlot, 'conversations', `${convUnknown}.db`), 'utf8')).toBe(
      'precious-slot-bytes'
    )

    // 3. Root/brain enumeration EACCES must classify as `unknown`, NEVER `unchanged`!
    const convEnum = 'a4a656b3-6007-4ca0-8b42-e3223c31ac7b'
    await mkdir(join(canonical, 'brain', convEnum), { recursive: true })
    await writeFile(join(canonical, 'conversations', `${convEnum}.db`), 'canon-enum-db')
    await writeFile(join(canonical, 'brain', convEnum, 'a.txt'), 'brain-a')
    const enumStaged = await prepareAntigravitySessionStore({
      ...base,
      sessionId: 'chat-enum-err',
      resumeNativeId: convEnum
    })
    fsFaults.failReaddirPaths.add(resolve(join(enumStaged.slotDir, 'brain', convEnum)))
    try {
      const enumStatus = await classifyStagedAntigravitySlot(enumStaged.slotDir, convEnum)
      expect(enumStatus.state).toBe('unknown')
    } finally {
      fsFaults.failReaddirPaths.clear()
    }
  })

  it('#13: fails closed (propagates EACCES/EIO) when canonical-only annotation fallback for an already-isolated parent is unreadable', async () => {
    const { dataDir, userHome, geminiDir, canonical } = await makeRoot('orca-agy-r2-13-')
    const convId = 'b1a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const parentSlot = antigravitySessionSlotDir(dataDir, 'chat-iso-parent')
    await mkdir(join(parentSlot, 'conversations'), { recursive: true })
    await mkdir(join(canonical, 'annotations'), { recursive: true })
    await writeFile(join(parentSlot, 'conversations', `${convId}.db`), 'isolated-parent-db')
    const canonAnnotation = join(canonical, 'annotations', `${convId}.pbtxt`)
    await writeFile(canonAnnotation, 'step_annotation: "must-not-drop"\n')

    fsFaults.failCopyFilePaths.add(resolve(canonAnnotation))
    try {
      // 1. Direct resume of already-isolated parent must propagate EACCES instead of swallowing.
      await expect(
        prepareAntigravitySessionStore({
          dataDirectory: dataDir,
          sessionId: 'chat-iso-parent',
          geminiDir,
          canonicalAppDataDir: canonical,
          isOrcaOwnedHome: false,
          userHome,
          isGoogleLogin: true,
          clearOverrideAuthState: false,
          resumeNativeId: convId
        })
      ).rejects.toThrow(/EACCES/)

      // 2. Forking from already-isolated parent must fail closed rather than publishing an annotation-less child.
      await expect(
        prepareAntigravityCopySlot({
          dataDirectory: dataDir,
          sourceSessionId: 'chat-iso-parent',
          targetSessionId: 'chat-iso-child',
          providerSessionId: convId,
          geminiDir,
          isOrcaOwnedHome: false,
          userHome,
          isGoogleLogin: true,
          clearOverrideAuthState: false
        })
      ).rejects.toThrow(/EACCES/)
    } finally {
      fsFaults.failCopyFilePaths.clear()
    }
  })

  it('#14: completes full 0.6.0 -> 0.7.0 -> export -> 0.6.0 new turn -> 0.7.0 re-upgrade round-trip and refuses ambiguous dual-branch divergence', async () => {
    const { dataDir, userHome, geminiDir, canonical } = await makeRoot('orca-agy-roundtrip-14-')
    const convId = 'c9a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const childId = 'c8a656b3-6007-4ca0-8b42-e3223c31ac7b'

    const writeTurns = (dbPath: string, turns: readonly string[]) => {
      const db = new Database(dbPath)
      try {
        db.exec('CREATE TABLE IF NOT EXISTS turns (seq INTEGER PRIMARY KEY, body TEXT NOT NULL)')
        const insert = db.prepare('INSERT OR REPLACE INTO turns (seq, body) VALUES (?, ?)')
        turns.forEach((body, idx) => insert.run(idx + 1, body))
      } finally {
        db.close()
      }
    }
    const readTurns = (dbPath: string): string[] => {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true })
      try {
        return db
          .prepare('SELECT body FROM turns ORDER BY seq')
          .all()
          .map((row) => String(row.body))
      } finally {
        db.close()
      }
    }

    // 1. Seed 0.6.0 canonical conversation (Turn 1) + brain + child brain + annotation.
    await mkdir(join(canonical, 'conversations'), { recursive: true })
    await mkdir(join(canonical, 'annotations'), { recursive: true })
    await mkdir(join(canonical, 'brain', convId, '.system_generated', 'subagents'), {
      recursive: true
    })
    await mkdir(join(canonical, 'brain', childId), { recursive: true })
    writeTurns(join(canonical, 'conversations', `${convId}.db`), ['turn-1-from-060'])
    await writeFile(join(canonical, 'annotations', `${convId}.pbtxt`), 'ann: "turn-1"\n')
    await writeFile(
      join(canonical, 'brain', convId, '.system_generated', 'subagents', `${childId}.json`),
      '{}'
    )
    await writeFile(join(canonical, 'brain', convId, 'summary.md'), 'brain-turn-1')
    await writeFile(join(canonical, 'brain', childId, 'sub.md'), 'sub-turn-1')

    const base = {
      dataDirectory: dataDir,
      sessionId: 'chat-roundtrip',
      geminiDir,
      canonicalAppDataDir: canonical,
      isOrcaOwnedHome: false,
      userHome,
      isGoogleLogin: true,
      clearOverrideAuthState: false,
      resumeNativeId: convId
    }

    // 2. Upgrade 0.6.0 -> 0.7.0: migrate into slot and commit; verify per-slot origin manifest.
    const up1 = await prepareAntigravitySessionStore(base)
    expect(up1.commitMigration).toBeDefined()
    await up1.commitMigration!()
    const originManifest = JSON.parse(
      await readFile(join(up1.slotDir, ANTIGRAVITY_SLOT_ORIGIN_FILE), 'utf8')
    )
    expect(originManifest).toMatchObject({
      version: 1,
      canonicalAppDataDir: resolve(canonical),
      homeKind: 'google-canonical',
      committedConversationIds: [convId]
    })

    // 3. Add Turn 2 inside 0.7.0 isolated slot.
    writeTurns(join(up1.slotDir, 'conversations', `${convId}.db`), [
      'turn-1-from-060',
      'turn-2-from-070'
    ])
    await writeFile(join(up1.slotDir, 'annotations', `${convId}.pbtxt`), 'ann: "turn-2"\n')
    await writeFile(join(up1.slotDir, 'brain', convId, 'summary.md'), 'brain-turn-2')
    await writeFile(join(up1.slotDir, 'brain', childId, 'sub.md'), 'sub-turn-2')

    // 4. Downgrade export back to canonical (auto-routed via .orca-slot-origin.json).
    const exported = await exportAntigravitySlotsToCanonical({
      slotRoots: [join(dataDir, 'agy-sessions')]
    })
    expect(exported.ok).toBe(true)
    expect(exported.exported).toBe(1)
    await expect(lstat(join(up1.slotDir, 'conversations', `${convId}.db`))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    expect(
      await lstat(join(up1.slotDir, ANTIGRAVITY_DOWNGRADE_HANDOFFS_DIR, `${convId}.json`))
    ).toBeTruthy()

    // 5. User resumes in 0.6.0 and adds Turn 3 directly in canonical store!
    writeTurns(join(canonical, 'conversations', `${convId}.db`), [
      'turn-1-from-060',
      'turn-2-from-070',
      'turn-3-from-060-after-downgrade'
    ])
    await writeFile(join(canonical, 'annotations', `${convId}.pbtxt`), 'ann: "turn-3"\n')
    await writeFile(join(canonical, 'brain', convId, 'summary.md'), 'brain-turn-3')
    await writeFile(join(canonical, 'brain', childId, 'sub.md'), 'sub-turn-3')

    // 6. Re-upgrade back to 0.7.0: MUST promote Turn 3 continuation cleanly into active slot!
    const up2 = await prepareAntigravitySessionStore(base)
    expect(up2.commitMigration).toBeDefined()
    await up2.commitMigration!()
    expect(readTurns(join(up2.slotDir, 'conversations', `${convId}.db`))).toEqual([
      'turn-1-from-060',
      'turn-2-from-070',
      'turn-3-from-060-after-downgrade'
    ])
    expect(await readFile(join(up2.slotDir, 'annotations', `${convId}.pbtxt`), 'utf8')).toBe(
      'ann: "turn-3"\n'
    )
    expect(await readFile(join(up2.slotDir, 'brain', convId, 'summary.md'), 'utf8')).toBe(
      'brain-turn-3'
    )
    expect(await readFile(join(up2.slotDir, 'brain', childId, 'sub.md'), 'utf8')).toBe('sub-turn-3')
    // Consumed handoff manifest is cleaned up after commit.
    await expect(
      lstat(join(up2.slotDir, ANTIGRAVITY_DOWNGRADE_HANDOFFS_DIR, `${convId}.json`))
    ).rejects.toMatchObject({ code: 'ENOENT' })

    // 7. Ambiguous dual-branch divergence guard: export again, mutate BOTH an unretired slot copy AND canonical -> refuse & quarantine!
    const exported2 = await exportAntigravitySlotsToCanonical({
      slotRoots: [join(dataDir, 'agy-sessions')]
    })
    expect(exported2.ok).toBe(true)
    writeTurns(join(canonical, 'conversations', `${convId}.db`), [
      'turn-1-from-060',
      'turn-2-from-070',
      'turn-3-from-060-after-downgrade',
      'turn-4-canon-branch'
    ])
    writeTurns(join(up2.slotDir, 'conversations', `${convId}.db`), [
      'turn-1-from-060',
      'turn-2-from-070',
      'turn-3-from-060-after-downgrade',
      'turn-4-slot-branch'
    ])
    await expect(prepareAntigravitySessionStore(base)).rejects.toThrow(/ambiguous/i)
    // Neither branch was overwritten.
    expect(readTurns(join(canonical, 'conversations', `${convId}.db`))).toContain(
      'turn-4-canon-branch'
    )
    expect(readTurns(join(up2.slotDir, 'conversations', `${convId}.db`))).toContain(
      'turn-4-slot-branch'
    )
  })

  it('#14: identical canonical + slot writes handoff, retires slot, and promotes 0.6.0 C2 continuation on 0.7.0 re-upgrade', async () => {
    const { dataDir, userHome, geminiDir, canonical } = await makeRoot('orca-agy-14-ident-rt-')
    const convId = 'd1a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const writeTurns = (dbPath: string, turns: readonly string[]) => {
      const db = new Database(dbPath)
      try {
        db.exec('CREATE TABLE IF NOT EXISTS turns (seq INTEGER PRIMARY KEY, body TEXT NOT NULL)')
        const insert = db.prepare('INSERT OR REPLACE INTO turns (seq, body) VALUES (?, ?)')
        turns.forEach((body, idx) => insert.run(idx + 1, body))
      } finally {
        db.close()
      }
    }
    const readTurns = (dbPath: string): string[] => {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true })
      try {
        return db
          .prepare('SELECT body FROM turns ORDER BY seq')
          .all()
          .map((row) => String(row.body))
      } finally {
        db.close()
      }
    }

    await mkdir(join(canonical, 'conversations'), { recursive: true })
    await mkdir(join(canonical, 'annotations'), { recursive: true })
    writeTurns(join(canonical, 'conversations', `${convId}.db`), ['c1-turn'])
    await writeFile(join(canonical, 'annotations', `${convId}.pbtxt`), 'ann: "c1"\n')

    const base = {
      dataDirectory: dataDir,
      sessionId: 'chat-identical-rt',
      geminiDir,
      canonicalAppDataDir: canonical,
      isOrcaOwnedHome: false,
      userHome,
      isGoogleLogin: true,
      clearOverrideAuthState: false,
      resumeNativeId: convId
    }

    // Upgrade to 0.7.0, then restore identical bytes in canonical to simulate non-fatal canonical archive/removal failure.
    const up1 = await prepareAntigravitySessionStore(base)
    const canonBytesBefore = await readFile(join(canonical, 'conversations', `${convId}.db`))
    await up1.commitMigration!()
    await writeFile(join(canonical, 'conversations', `${convId}.db`), canonBytesBefore)
    await writeFile(join(canonical, 'annotations', `${convId}.pbtxt`), 'ann: "c1"\n')

    // Export identical slot -> MUST verify SQLite, write handoff manifest, and retire active slot!
    const exported = await exportAntigravitySlotsToCanonical({
      slotRoots: [join(dataDir, 'agy-sessions')]
    })
    expect(exported.ok).toBe(true)
    expect(exported.handedOffIdentical).toBe(1)
    expect(exported.items).toMatchObject([
      { conversationId: convId, status: 'handed-off-identical' }
    ])
    await expect(lstat(join(up1.slotDir, 'conversations', `${convId}.db`))).rejects.toMatchObject({
      code: 'ENOENT'
    })
    expect(await lstat(antigravityDowngradeHandoffPath(up1.slotDir, convId))).toBeTruthy()

    // 0.6.0 appends C2 directly in canonical.
    writeTurns(join(canonical, 'conversations', `${convId}.db`), ['c1-turn', 'c2-from-060'])
    await writeFile(join(canonical, 'annotations', `${convId}.pbtxt`), 'ann: "c2"\n')

    // 0.7.0 re-upgrade MUST promote C2 cleanly instead of reading an unretired C1 slot!
    const up2 = await prepareAntigravitySessionStore(base)
    expect(up2.commitMigration).toBeDefined()
    await up2.commitMigration!()
    expect(readTurns(join(up2.slotDir, 'conversations', `${convId}.db`))).toEqual([
      'c1-turn',
      'c2-from-060'
    ])
    expect(await readFile(join(up2.slotDir, 'annotations', `${convId}.pbtxt`), 'utf8')).toBe(
      'ann: "c2"\n'
    )
  })

  it('R31: re-upgrade interrupted after staging C2 retries idempotently, preserves sole canonical on handoff-clear failure, and still blocks genuine divergence', async () => {
    const { dataDir, userHome, geminiDir, canonical } = await makeRoot('orca-agy-r31-')
    const convId = 'e1a656b3-6007-4ca0-8b42-e3223c31ac7b'
    const writeTurns = (dbPath: string, turns: readonly string[]) => {
      const db = new Database(dbPath)
      try {
        db.exec('CREATE TABLE IF NOT EXISTS turns (seq INTEGER PRIMARY KEY, body TEXT NOT NULL)')
        const insert = db.prepare('INSERT OR REPLACE INTO turns (seq, body) VALUES (?, ?)')
        turns.forEach((body, idx) => insert.run(idx + 1, body))
      } finally {
        db.close()
      }
    }
    const readTurns = (dbPath: string): string[] => {
      const db = new Database(dbPath, { readonly: true, fileMustExist: true })
      try {
        return db
          .prepare('SELECT body FROM turns ORDER BY seq')
          .all()
          .map((row) => String(row.body))
      } finally {
        db.close()
      }
    }

    await mkdir(join(canonical, 'conversations'), { recursive: true })
    await mkdir(join(canonical, 'annotations'), { recursive: true })
    await mkdir(join(canonical, 'brain', convId), { recursive: true })
    writeTurns(join(canonical, 'conversations', `${convId}.db`), ['c1'])
    await writeFile(join(canonical, 'annotations', `${convId}.pbtxt`), 'ann: "c1"\n')
    await writeFile(join(canonical, 'brain', convId, 'plan.md'), 'brain-c1')

    const base = {
      dataDirectory: dataDir,
      sessionId: 'chat-r31',
      geminiDir,
      canonicalAppDataDir: canonical,
      isOrcaOwnedHome: false,
      userHome,
      isGoogleLogin: true,
      clearOverrideAuthState: false,
      resumeNativeId: convId
    }

    // 1. Upgrade -> export handoff -> 0.6.0 appends C2.
    const up1 = await prepareAntigravitySessionStore(base)
    await up1.commitMigration!()
    const exp1 = await exportAntigravitySlotsToCanonical({
      slotRoots: [join(dataDir, 'agy-sessions')]
    })
    expect(exp1.ok).toBe(true)
    writeTurns(join(canonical, 'conversations', `${convId}.db`), ['c1', 'c2'])
    await writeFile(join(canonical, 'annotations', `${convId}.pbtxt`), 'ann: "c2"\n')
    await writeFile(join(canonical, 'brain', convId, 'plan.md'), 'brain-c2')

    // 2. First re-upgrade stages C2 and crashes BEFORE commit/discard (leaving .db.migrating + handoff).
    const firstStage = await stageAntigravitySessionMigration(
      canonical,
      up1.slotDir,
      convId,
      true,
      process.platform
    )
    expect(firstStage).toBeDefined()
    expect(await lstat(join(up1.slotDir, 'conversations', `${convId}.db.migrating`))).toBeTruthy()
    // Volatile -shm sidecar appearing before crash must also not trigger false divergence.
    await writeFile(join(up1.slotDir, 'conversations', `${convId}.db-shm`), 'shm-cache-bytes')

    // 3. Retry stageAntigravitySessionMigration MUST succeed idempotently (never handoff-both-branches-diverged!).
    const retryStage = await stageAntigravitySessionMigration(
      canonical,
      up1.slotDir,
      convId,
      true,
      process.platform
    )
    expect(retryStage).toBeDefined()

    // 4. If consuming/clearing the handoff manifest fails during commit, commit MUST reject and NOT remove canonical!
    const handoffPath = antigravityDowngradeHandoffPath(up1.slotDir, convId)
    fsFaults.failRmPaths.add(resolve(handoffPath))
    try {
      await expect(retryStage!.commit()).rejects.toThrow(/EACCES/)
      expect(await lstat(join(canonical, 'conversations', `${convId}.db`))).toBeTruthy()
      expect(await lstat(handoffPath)).toBeTruthy()
      expect(await lstat(join(up1.slotDir, 'conversations', `${convId}.db.migrating`))).toBeTruthy()
    } finally {
      fsFaults.failRmPaths.clear()
    }

    // 5. Once handoff manifest is writable again, retry succeeds cleanly and promotes C2!
    const recovered = await prepareAntigravitySessionStore(base)
    expect(recovered.commitMigration).toBeDefined()
    await recovered.commitMigration!()
    expect(readTurns(join(up1.slotDir, 'conversations', `${convId}.db`))).toEqual(['c1', 'c2'])
    expect(await readFile(join(up1.slotDir, 'annotations', `${convId}.pbtxt`), 'utf8')).toBe(
      'ann: "c2"\n'
    )
    await expect(lstat(handoffPath)).rejects.toMatchObject({ code: 'ENOENT' })

    // 6. Genuine divergence even when .db.migrating exists (staged slot mutated after staging) MUST still fail closed!
    const exp2 = await exportAntigravitySlotsToCanonical({
      slotRoots: [join(dataDir, 'agy-sessions')]
    })
    expect(exp2.ok).toBe(true)
    writeTurns(join(canonical, 'conversations', `${convId}.db`), ['c1', 'c2', 'c3-canon'])
    const stagedBeforeMutate = await stageAntigravitySessionMigration(
      canonical,
      up1.slotDir,
      convId,
      true,
      process.platform
    )
    expect(stagedBeforeMutate).toBeDefined()
    writeTurns(join(up1.slotDir, 'conversations', `${convId}.db`), ['c1', 'c2', 'c3-slot-diverged'])
    await expect(
      stageAntigravitySessionMigration(canonical, up1.slotDir, convId, true, process.platform)
    ).rejects.toThrow(/handoff-both-branches-diverged/)
    expect(readTurns(join(canonical, 'conversations', `${convId}.db`))).toContain('c3-canon')
    expect(readTurns(join(up1.slotDir, 'conversations', `${convId}.db`))).toContain(
      'c3-slot-diverged'
    )
  })
})
