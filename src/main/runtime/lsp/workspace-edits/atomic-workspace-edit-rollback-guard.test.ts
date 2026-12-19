import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  isIgnoredLspWatchedPath,
  LSP_FILE_CHANGE_TYPE,
  LSP_WATCH_KIND,
  matchesAnyWatchedFileSpec,
  matchesWatchedFileSpec
} from '../file-watching/lsp-watched-file-matcher'
import { hostPathToFileUri } from '../process-launch/wsl-lsp-uri-translator'
import {
  AtomicWorkspaceEditApplier,
  defaultWorkspaceEditCommitFs
} from './atomic-workspace-edit-applier'

const tempDirs: string[] = []

function resolveSafeTempBaseDir(): string {
  const candidate = os.tmpdir()
  return process.platform === 'win32' &&
    process.env.LOCALAPPDATA &&
    candidate.toLowerCase().includes('\\appdata\\roaming\\orca')
    ? path.join(process.env.LOCALAPPDATA, 'Temp')
    : candidate
}

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(resolveSafeTempBaseDir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined)
  }
})

describe('AtomicWorkspaceEditApplier Round 3 rollback & watcher invariants', () => {
  it('never clobbers an occupied destination during double-fault rollback of overwrite rename', async () => {
    const ws = await createTempDir('orca-lsp-double-fault-')
    const fileA = path.join(ws, 'a.ts')
    const fileB = path.join(ws, 'b.ts')
    const fileC = path.join(ws, 'c.ts')
    await writeFile(fileA, 'export const fromA = 111;\n', 'utf8')
    await writeFile(fileB, 'export const originalB = 222;\n', 'utf8')
    await writeFile(fileC, 'export const untouchedC = 333;\n', 'utf8')

    let renameStep = 0
    const applier = new AtomicWorkspaceEditApplier({
      fs: {
        rename: async (fromPath, toPath) => {
          renameStep += 1
          // 1: b.ts -> bak-0 (succeeds)
          // 2: a.ts -> b.ts (succeeds; b.ts now holds a.ts content!)
          // 3: c.ts -> bak-1 (fails mid-commit!)
          if (renameStep === 3) {
            throw new Error('Simulated mid-commit EIO on c.ts')
          }
          // 4: undo tries moving b.ts -> a.ts (fails with EBUSY, leaving a.ts content at b.ts!)
          if (renameStep === 4) {
            throw new Error('EBUSY: locked moving b.ts back to a.ts')
          }
          await defaultWorkspaceEditCommitFs.rename(fromPath, toPath)
        }
      }
    })

    const res = await applier.apply({
      worktree: ws,
      edit: {
        documentChanges: [
          {
            kind: 'rename',
            oldUri: hostPathToFileUri(fileA),
            newUri: hostPathToFileUri(fileB),
            options: { overwrite: true }
          },
          { kind: 'delete', uri: hostPathToFileUri(fileC) }
        ]
      }
    })

    expect(res.applied).toBe(false)
    expect(res.conflictReason).toContain('Simulated mid-commit EIO on c.ts')
    expect(res.conflictReason).toContain('EBUSY')
    expect(res.conflictReason).toContain('Rollback refused to overwrite occupied path')
    expect(renameStep).toBe(4)

    // `b.ts` MUST retain `a.ts`'s content, and `bak-0` MUST retain `b.ts`'s original content!
    expect(await readFile(fileB, 'utf8')).toBe('export const fromA = 111;\n')
    expect(await readFile(fileC, 'utf8')).toBe('export const untouchedC = 333;\n')

    const txDir = (await readdir(ws)).find((entry) => entry.startsWith('.orca-lsp-tx-'))
    expect(txDir).toBeDefined()
    const preservedBak = path.join(ws, txDir!, 'bak-0')
    expect(res.conflictReason).toContain(preservedBak)
    expect(await readFile(preservedBak, 'utf8')).toBe('export const originalB = 222;\n')
  })

  it('ignores .orca-lsp-tx-* transaction staging directories in LSP watched-file matchers', () => {
    const spec = { pattern: '**/*', kind: LSP_WATCH_KIND.All }
    const stagedTmp = '/repo/.orca-lsp-tx-9a8b7c/tmp-0'
    const stagedBak = 'C:\\repo\\.orca-lsp-tx-9a8b7c\\bak-0'

    expect(isIgnoredLspWatchedPath(stagedTmp)).toBe(true)
    expect(isIgnoredLspWatchedPath(stagedBak)).toBe(true)
    expect(
      matchesWatchedFileSpec(
        { filePath: stagedTmp, type: LSP_FILE_CHANGE_TYPE.Created },
        '/repo',
        spec
      )
    ).toBe(false)
    expect(
      matchesAnyWatchedFileSpec(
        { filePath: stagedBak, type: LSP_FILE_CHANGE_TYPE.Deleted },
        'C:\\repo',
        [spec]
      )
    ).toBe(false)
    expect(
      matchesAnyWatchedFileSpec(
        { filePath: '/repo/src/index.ts', type: LSP_FILE_CHANGE_TYPE.Changed },
        '/repo',
        [spec]
      )
    ).toBe(true)
  })
})
