import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { getDiskBaselineSignature } from '../../../../shared/file-write/disk-baseline-signature'
import { hostPathToFileUri } from '../process-launch/wsl-lsp-uri-translator'
import {
  disposeRuntimeLspSupervisor,
  getRuntimeLspSupervisor,
  type RuntimeLspSupervisorOwner
} from '../runtime-lsp-supervisor-registry'
import {
  AtomicWorkspaceEditApplier,
  defaultWorkspaceEditCommitFs
} from './atomic-workspace-edit-applier'

const tempDirs: string[] = []
const r = (sl: number, sc: number, el: number, ec: number) => ({
  start: { line: sl, character: sc },
  end: { line: el, character: ec }
})
const docEdit = (
  filePath: string,
  edits: { range: ReturnType<typeof r>; newText: string }[],
  version: number | null = null
) => ({ textDocument: { uri: hostPathToFileUri(filePath), version }, edits })

function resolveSafeTempBaseDir(): string {
  const candidate = os.tmpdir()
  if (
    process.platform === 'win32' &&
    process.env.LOCALAPPDATA &&
    candidate.toLowerCase().includes('\\appdata\\roaming\\orca')
  ) {
    return path.join(process.env.LOCALAPPDATA, 'Temp')
  }
  return candidate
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

describe('AtomicWorkspaceEditApplier', () => {
  it('aborts the entire multi-file transaction on SHA-256, baseline signature, or mtime mismatch with zero disk writes', async () => {
    const ws = await createTempDir('orca-lsp-precond-')
    const fileA = path.join(ws, 'a.ts')
    const fileB = path.join(ws, 'b.ts')
    const createdC = path.join(ws, 'c.ts')
    await writeFile(fileA, 'export const alpha = 1;\n', 'utf8')
    await writeFile(fileB, 'export const beta = 2;\n', 'utf8')

    const applier = new AtomicWorkspaceEditApplier()
    const validShaA = createHash('sha256').update('export const alpha = 1;\n').digest('hex')

    const shaMismatch = await applier.apply({
      worktree: ws,
      preconditions: [
        { filePath: fileA, expectedSha256: validShaA },
        { filePath: fileB, expectedSha256: '0'.repeat(64) }
      ],
      edit: {
        documentChanges: [
          docEdit(fileA, [{ range: r(0, 13, 0, 18), newText: 'renamedAlpha' }]),
          { kind: 'create', uri: hostPathToFileUri(createdC) }
        ]
      }
    })
    expect(shaMismatch.applied).toBe(false)
    expect(shaMismatch.conflictReason).toContain('SHA-256 mismatch')
    expect(await readFile(fileA, 'utf8')).toBe('export const alpha = 1;\n')
    await expect(stat(createdC)).rejects.toThrow()

    const statB = await stat(fileB)
    const mtimeMismatch = await applier.apply({
      worktree: ws,
      preconditions: [{ filePath: fileB, expectedMtimeMs: statB.mtimeMs + 10_000 }],
      edit: {
        changes: {
          [hostPathToFileUri(fileA)]: [{ range: r(0, 13, 0, 18), newText: 'renamedAlpha' }]
        }
      }
    })
    expect(mtimeMismatch.applied).toBe(false)
    expect(mtimeMismatch.conflictReason).toContain('mtime mismatch')
    expect(await readFile(fileA, 'utf8')).toBe('export const alpha = 1;\n')

    const sigMismatch = await applier.apply({
      worktree: ws,
      preconditions: [
        { filePath: fileB, expectedSha256: getDiskBaselineSignature('stale disk baseline') }
      ],
      edit: {
        changes: {
          [hostPathToFileUri(fileA)]: [{ range: r(0, 13, 0, 18), newText: 'renamedAlpha' }]
        }
      }
    })
    expect(sigMismatch.applied).toBe(false)
    expect(sigMismatch.conflictReason).toContain('baseline signature mismatch')
    expect(await readFile(fileA, 'utf8')).toBe('export const alpha = 1;\n')
  })

  it('rejects path traversal, .git metadata writes, and symlink escapes outside the workspace before any disk write', async () => {
    const ws = await createTempDir('orca-lsp-sec-ws-')
    const outsideDir = await createTempDir('orca-lsp-sec-out-')
    const safeFile = path.join(ws, 'safe.ts')
    const gitDir = path.join(ws, '.git')
    const gitConfig = path.join(gitDir, 'config')
    const outsideSecret = path.join(outsideDir, 'secret.ts')
    const symlinkedDir = path.join(ws, 'linked-outside')

    await mkdir(gitDir, { recursive: true })
    await writeFile(safeFile, 'export const safe = 1;\n', 'utf8')
    await writeFile(gitConfig, '[core]\n\trepositoryformatversion = 0\n', 'utf8')
    await writeFile(outsideSecret, 'export const secret = "untouched";\n', 'utf8')
    await symlink(outsideDir, symlinkedDir, process.platform === 'win32' ? 'junction' : 'dir')

    const applier = new AtomicWorkspaceEditApplier()
    const safeEdit = docEdit(safeFile, [{ range: r(0, 13, 0, 17), newText: 'mutated' }])
    const traversalUri = `${hostPathToFileUri(ws).replace(/\/+$/, '')}/../../etc/passwd`

    const traversalResult = await applier.apply({
      worktree: ws,
      edit: { documentChanges: [safeEdit, { kind: 'create', uri: traversalUri }] }
    })
    expect(traversalResult.applied).toBe(false)
    expect(traversalResult.conflictReason).toContain('outside workspace boundary')

    const gitResult = await applier.apply({
      worktree: ws,
      edit: {
        documentChanges: [
          safeEdit,
          docEdit(gitConfig, [{ range: r(0, 0, 0, 0), newText: '# x\n' }])
        ]
      }
    })
    expect(gitResult.applied).toBe(false)
    expect(gitResult.conflictReason).toContain('.git metadata')

    const symlinkResult = await applier.apply({
      worktree: ws,
      edit: {
        documentChanges: [
          safeEdit,
          docEdit(path.join(symlinkedDir, 'secret.ts'), [
            { range: r(0, 13, 0, 19), newText: 'pwned' }
          ])
        ]
      }
    })
    expect(symlinkResult.applied).toBe(false)
    expect(symlinkResult.conflictReason).toContain('symlink')

    expect(await readFile(safeFile, 'utf8')).toBe('export const safe = 1;\n')
    expect(await readFile(gitConfig, 'utf8')).toBe('[core]\n\trepositoryformatversion = 0\n')
    expect(await readFile(outsideSecret, 'utf8')).toBe('export const secret = "untouched";\n')
  })

  it('applies mixed UTF-16 CRLF TextDocumentEdit, CreateFile, RenameFile, DeleteFile atomically, skips open buffers, and rolls back on mid-commit failure', async () => {
    const ws = await createTempDir('orca-lsp-mixed-')
    const crlfFile = path.join(ws, 'emoji.ts')
    const openDirtyFile = path.join(ws, 'open-dirty.ts')
    const oldMod = path.join(ws, 'old-mod.ts')
    const renamedMod = path.join(ws, 'renamed-mod.ts')
    const obsoleteFile = path.join(ws, 'obsolete.ts')
    const generatedFile = path.join(ws, 'nested', 'generated.ts')

    // "🚀" occupies 2 UTF-16 code units, placing `calcTotal` at UTF-16 character 34..43.
    await writeFile(
      crlfFile,
      'const tag = "🚀"; export function calcTotal() {\r\n  return tag;\r\n}\r\n',
      'utf8'
    )
    await writeFile(openDirtyFile, 'export const dirtyOnDisk = 1;\n', 'utf8')
    await writeFile(oldMod, 'export const movedValue = 7;\r\n', 'utf8')
    await writeFile(obsoleteFile, 'export const dead = 0;\n', 'utf8')

    const fakeRuntime: RuntimeLspSupervisorOwner = {
      resolveRuntimeFileTarget: async () => {
        throw new Error('unused')
      }
    }
    const supervisor = getRuntimeLspSupervisor(fakeRuntime)

    try {
      const overlapRes = await supervisor.applyWorkspaceEdit({
        worktree: ws,
        edit: {
          changes: {
            [hostPathToFileUri(crlfFile)]: [
              { range: r(0, 0, 0, 8), newText: 'let' },
              { range: r(0, 5, 0, 10), newText: 'x' }
            ]
          }
        }
      })
      expect(overlapRes.applied).toBe(false)
      expect(overlapRes.conflictReason).toContain('Overlapping')

      const applied = await supervisor.applyWorkspaceEdit({
        worktree: ws,
        openBufferPaths: [openDirtyFile],
        edit: {
          documentChanges: [
            docEdit(crlfFile, [
              { range: r(0, 0, 0, 0), newText: '// banner\n' },
              { range: r(0, 34, 0, 43), newText: 'computeSum' }
            ]),
            docEdit(openDirtyFile, [{ range: r(0, 13, 0, 24), newText: 'shouldSkipDisk' }], 3),
            { kind: 'create', uri: hostPathToFileUri(generatedFile) },
            docEdit(generatedFile, [
              { range: r(0, 0, 0, 0), newText: 'export const gen = true;\n' }
            ]),
            {
              kind: 'rename',
              oldUri: hostPathToFileUri(oldMod),
              newUri: hostPathToFileUri(renamedMod)
            },
            { kind: 'delete', uri: hostPathToFileUri(obsoleteFile) }
          ]
        }
      })

      expect(applied.applied).toBe(true)
      expect(applied.createdPaths).toEqual([generatedFile])
      expect(applied.deletedPaths).toEqual([obsoleteFile])
      expect(applied.renamedPaths).toEqual([{ fromPath: oldMod, toPath: renamedMod }])
      expect(applied.modifiedDiskPaths).toEqual([crlfFile])
      expect(await readFile(crlfFile, 'utf8')).toBe(
        '// banner\r\nconst tag = "🚀"; export function computeSum() {\r\n  return tag;\r\n}\r\n'
      )
      expect(await readFile(openDirtyFile, 'utf8')).toBe('export const dirtyOnDisk = 1;\n')
      expect(await readFile(generatedFile, 'utf8')).toBe('export const gen = true;\n')
      expect(await readFile(renamedMod, 'utf8')).toBe('export const movedValue = 7;\r\n')
      await expect(stat(oldMod)).rejects.toThrow()
      await expect(stat(obsoleteFile)).rejects.toThrow()

      let renameCalls = 0
      const failingApplier = new AtomicWorkspaceEditApplier({
        fs: {
          rename: async (fromPath, toPath) => {
            if (++renameCalls === 3) {
              throw new Error('Simulated mid-commit EIO')
            }
            await defaultWorkspaceEditCommitFs.rename(fromPath, toPath)
          }
        }
      })
      const rolledBack = await failingApplier.apply({
        worktree: ws,
        edit: {
          documentChanges: [
            docEdit(renamedMod, [{ range: r(0, 13, 0, 23), newText: 'corrupted' }]),
            { kind: 'delete', uri: hostPathToFileUri(generatedFile) }
          ]
        }
      })
      expect(rolledBack.applied).toBe(false)
      expect(rolledBack.conflictReason).toContain('rolled back')
      expect(await readFile(renamedMod, 'utf8')).toBe('export const movedValue = 7;\r\n')
      expect(await readFile(generatedFile, 'utf8')).toBe('export const gen = true;\n')
    } finally {
      await disposeRuntimeLspSupervisor(fakeRuntime)
    }
  })
})
