import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { hostPathToFileUri } from '../process-launch/wsl-lsp-uri-translator'
import { LspSessionDocumentTracker } from '../session-pool/lsp-session-document-tracker'
import {
  handleIncomingServerRequest,
  type ServerMessageSessionContext
} from '../session-pool/lsp-session-server-requests'
import {
  AtomicWorkspaceEditApplier,
  applyUtf16TextEditsPreservingEol,
  defaultWorkspaceEditCommitFs
} from './atomic-workspace-edit-applier'

const tempDirs: string[] = []
const r = (sl: number, sc: number, el: number, ec: number) => ({
  start: { line: sl, character: sc },
  end: { line: el, character: ec }
})
const docEdit = (filePath: string, edits: { range: ReturnType<typeof r>; newText: string }[]) => ({
  textDocument: { uri: hostPathToFileUri(filePath), version: null },
  edits
})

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

describe('AtomicWorkspaceEditApplier Round 2 invariants', () => {
  it('preserves backup files on disk and reports their paths when a rollback restore step fails', async () => {
    const ws = await createTempDir('orca-lsp-rb-preserve-')
    const precious = path.join(ws, 'precious.ts')
    const second = path.join(ws, 'second.ts')
    await writeFile(precious, 'export const precious = 999;\n', 'utf8')
    await writeFile(second, 'export const second = 2;\n', 'utf8')

    let renameCount = 0
    const applier = new AtomicWorkspaceEditApplier({
      fs: {
        rename: async (fromPath, toPath) => {
          renameCount += 1
          if (renameCount === 2) {
            throw new Error('Simulated mid-commit EIO')
          }
          if (renameCount === 3) {
            throw new Error('EBUSY: resource busy or locked restoring precious.ts')
          }
          await defaultWorkspaceEditCommitFs.rename(fromPath, toPath)
        }
      }
    })

    const res = await applier.apply({
      worktree: ws,
      edit: {
        documentChanges: [
          { kind: 'delete', uri: hostPathToFileUri(precious) },
          { kind: 'delete', uri: hostPathToFileUri(second) }
        ]
      }
    })
    expect(res.applied).toBe(false)
    expect(res.conflictReason).toContain('Simulated mid-commit EIO')
    expect(res.conflictReason).toContain('EBUSY')
    expect(res.conflictReason).toContain('preserved backup(s) on disk:')

    const txDirName = (await readdir(ws)).find((name) => name.startsWith('.orca-lsp-tx-'))
    expect(txDirName).toBeDefined()
    const bakPath = path.join(ws, txDirName!, 'bak-0')
    expect(res.conflictReason).toContain(bakPath)
    expect(await readFile(bakPath, 'utf8')).toBe('export const precious = 999;\n')
    expect(await readFile(second, 'utf8')).toBe('export const second = 2;\n')
  })

  it('resolves chained RenameFile(dir1 -> dir2) + TextDocumentEdit(dir2/x.ts) and rejects stale post-rename dir1/x.ts', async () => {
    const ws = await createTempDir('orca-lsp-chained-dir-')
    const dir1 = path.join(ws, 'dir1')
    const dir2 = path.join(ws, 'dir2')
    await mkdir(path.join(dir1, 'sub'), { recursive: true })
    await writeFile(path.join(dir1, 'x.ts'), 'export const val = 1;\n', 'utf8')
    await writeFile(path.join(dir1, 'sub', 'y.ts'), 'export const nested = 2;\n', 'utf8')

    const applier = new AtomicWorkspaceEditApplier()
    const staleOldPath = await applier.apply({
      worktree: ws,
      edit: {
        documentChanges: [
          { kind: 'rename', oldUri: hostPathToFileUri(dir1), newUri: hostPathToFileUri(dir2) },
          docEdit(path.join(dir1, 'x.ts'), [{ range: r(0, 19, 0, 20), newText: '9' }])
        ]
      }
    })
    expect(staleOldPath.applied).toBe(false)
    expect(staleOldPath.conflictReason).toContain('does not exist')
    expect(await readFile(path.join(dir1, 'x.ts'), 'utf8')).toBe('export const val = 1;\n')

    const chainedOk = await applier.apply({
      worktree: ws,
      edit: {
        documentChanges: [
          docEdit(path.join(dir1, 'x.ts'), [{ range: r(0, 13, 0, 16), newText: 'renamedVal' }]),
          { kind: 'rename', oldUri: hostPathToFileUri(dir1), newUri: hostPathToFileUri(dir2) },
          docEdit(path.join(dir2, 'x.ts'), [{ range: r(0, 26, 0, 27), newText: '42' }]),
          docEdit(path.join(dir2, 'sub', 'y.ts'), [{ range: r(0, 22, 0, 23), newText: '99' }])
        ]
      }
    })
    expect(chainedOk.applied).toBe(true)
    await expect(stat(dir1)).rejects.toThrow()
    expect(await readFile(path.join(dir2, 'x.ts'), 'utf8')).toBe('export const renamedVal = 42;\n')
    expect(await readFile(path.join(dir2, 'sub', 'y.ts'), 'utf8')).toBe(
      'export const nested = 99;\n'
    )
    expect((await readdir(ws)).filter((n) => n.startsWith('.orca-lsp-tx-'))).toEqual([])
  })

  it('ignores legacy changes when documentChanges is defined and blocks nested .git directory or gitfile mutations', async () => {
    const ws = await createTempDir('orca-lsp-precedence-git-')
    const fileA = path.join(ws, 'a.ts')
    const submodDir = path.join(ws, 'packages', 'submod')
    const submodGitFile = path.join(ws, 'packages', 'wt-sub', '.git')
    await mkdir(path.join(submodDir, '.git'), { recursive: true })
    await mkdir(path.dirname(submodGitFile), { recursive: true })
    await writeFile(fileA, 'export const a = 1;\n', 'utf8')
    await writeFile(path.join(submodDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
    await writeFile(submodGitFile, 'gitdir: ../../.git/worktrees/wt-sub\n', 'utf8')

    const applier = new AtomicWorkspaceEditApplier()
    const precedenceRes = await applier.apply({
      worktree: ws,
      edit: {
        documentChanges: [docEdit(fileA, [{ range: r(0, 17, 0, 18), newText: '2' }])],
        changes: {
          [hostPathToFileUri(fileA)]: [{ range: r(0, 17, 0, 18), newText: '999' }],
          [hostPathToFileUri(path.join(ws, 'missing.ts'))]: [{ range: r(0, 0, 0, 1), newText: 'x' }]
        }
      }
    })
    expect(precedenceRes.applied).toBe(true)
    expect(await readFile(fileA, 'utf8')).toBe('export const a = 2;\n')

    const nestedGitDelete = await applier.apply({
      worktree: ws,
      edit: {
        documentChanges: [
          { kind: 'delete', uri: hostPathToFileUri(submodDir), options: { recursive: true } }
        ]
      }
    })
    expect(nestedGitDelete.applied).toBe(false)
    expect(nestedGitDelete.conflictReason).toContain('nested .git metadata')
    const wtSub = hostPathToFileUri(path.join(ws, 'packages', 'wt-sub'))
    const wtMoved = hostPathToFileUri(path.join(ws, 'packages', 'wt-moved'))
    const nestedGitRename = await applier.apply({
      worktree: ws,
      edit: { documentChanges: [{ kind: 'rename', oldUri: wtSub, newUri: wtMoved }] }
    })
    expect(nestedGitRename.applied).toBe(false)
    expect(nestedGitRename.conflictReason).toContain('nested .git metadata')
  })

  it('clamps EOF ranges, rejects surrogate-pair splits, preserves leading BOM, and preserves in-workspace symlinks', async () => {
    expect(
      applyUtf16TextEditsPreservingEol('\uFEFFconst x = 1;\r\n', [
        { range: r(0, 6, 0, 7), newText: 'total' }
      ])
    ).toEqual({ ok: true, content: '\uFEFFconst total = 1;\r\n' })

    expect(
      applyUtf16TextEditsPreservingEol('line1\r\nline2', [
        { range: r(0, 0, 50, 999), newText: 'replaced\nwhole' }
      ])
    ).toEqual({ ok: true, content: 'replaced\r\nwhole' })

    const splitOutcome = applyUtf16TextEditsPreservingEol('const s="🚀";\n', [
      { range: r(0, 9, 0, 10), newText: 'X' }
    ])
    expect(splitOutcome.ok).toBe(false)
    if (!splitOutcome.ok) {
      expect(splitOutcome.reason).toContain('surrogate pair')
    }

    const ws = await createTempDir('orca-lsp-inws-symlink-')
    const realTarget = path.join(ws, 'real.ts')
    const linkFile = path.join(ws, 'alias.ts')
    await writeFile(realTarget, 'export const v = 1;\n', 'utf8')
    const created = await symlink(realTarget, linkFile, 'file').then(
      () => true,
      () => false
    )
    if (created) {
      const applier = new AtomicWorkspaceEditApplier()
      const res = await applier.apply({
        worktree: ws,
        edit: { documentChanges: [docEdit(linkFile, [{ range: r(0, 17, 0, 18), newText: '5' }])] }
      })
      expect(res.applied).toBe(true)
      expect((await lstat(linkFile)).isSymbolicLink()).toBe(true)
      expect(await readFile(realTarget, 'utf8')).toBe('export const v = 5;\n')
    }
  })

  it('refuses server-initiated workspace/applyEdit when target or ancestor directory has an open editor buffer', async () => {
    const ws = await createTempDir('orca-lsp-srv-edit-')
    const openFile = path.join(ws, 'src', 'open.ts')
    const unopenedFile = path.join(ws, 'src', 'disk-only.ts')
    await mkdir(path.dirname(openFile), { recursive: true })
    await writeFile(openFile, 'export const onDisk = 1;\n', 'utf8')
    await writeFile(unopenedFile, 'export const diskOnly = 1;\n', 'utf8')

    const tracker = new LspSessionDocumentTracker()
    tracker.recordOpen({
      filePath: openFile,
      languageId: 'typescript',
      documentUri: hostPathToFileUri(openFile),
      syncKind: 'open',
      version: 2,
      text: '// dirty unsaved prefix\nexport const onDisk = 1;\n'
    })

    const applier = new AtomicWorkspaceEditApplier()
    const descriptor = new LspDescriptorRegistry().getDescriptor('vtsls')!
    const ctx: ServerMessageSessionContext = {
      sessionKey: `local|${ws}|vtsls`,
      serverId: 'vtsls',
      executionHostId: 'local',
      projectRoot: path.join(ws, 'src'),
      workspaceBoundary: ws,
      projectRootUri: hostPathToFileUri(path.join(ws, 'src')),
      descriptor,
      trustedWorkspace: true,
      activeProgressTokens: new Map(),
      registeredCapabilitiesById: new Map(),
      isDocumentShadow: () => false,
      getOpenDocuments: () => tracker.getOpenDocuments(),
      getConfigurationProvider: () => null,
      getApplyWorkspaceEditHandler: () => applier.asHandler(),
      getDiagnosticBackpressureTransform: () => null,
      onCapabilitiesUpdated: () => {},
      onProgressUpdated: () => {},
      emitPushEvent: () => {}
    }

    expect(
      await handleIncomingServerRequest(ctx, 'workspace/applyEdit', {
        edit: { documentChanges: [docEdit(openFile, [{ range: r(1, 22, 1, 23), newText: '9' }])] }
      })
    ).toEqual({ applied: false, failureReason: 'Target document is open in editor buffer' })
    expect(await readFile(openFile, 'utf8')).toBe('export const onDisk = 1;\n')

    const srcUri = hostPathToFileUri(path.join(ws, 'src'))
    const renamedSrcUri = hostPathToFileUri(path.join(ws, 'renamed-src'))
    expect(
      await handleIncomingServerRequest(ctx, 'workspace/applyEdit', {
        edit: { documentChanges: [{ kind: 'rename', oldUri: srcUri, newUri: renamedSrcUri }] }
      })
    ).toEqual({ applied: false, failureReason: 'Target document is open in editor buffer' })
    expect(
      await handleIncomingServerRequest(ctx, 'workspace/applyEdit', {
        edit: {
          documentChanges: [docEdit(unopenedFile, [{ range: r(0, 24, 0, 25), newText: '7' }])]
        }
      })
    ).toEqual({ applied: true })
    expect(await readFile(unopenedFile, 'utf8')).toBe('export const diskOnly = 7;\n')
  })
})
