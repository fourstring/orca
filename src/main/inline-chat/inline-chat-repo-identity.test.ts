import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { GitCommandTimeoutError } from '../../shared/git/commands/git-command-timeout'
import { WslGitSkippedError } from '../git/command-runner/host-routing/local-git-runtime-route'
import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import {
  createInlineChatRepoIdentityResolver,
  extractInlineChatRemoteKeys,
  invalidateInlineChatRepoIdentityCache,
  normalizeInlineChatIdentityPath,
  normalizeInlineChatRemoteKey,
  parseGitRevParsePaths,
  resolveInlineChatRepoIdentity,
  resolveTrunkRef,
  toInlineChatRepoIdentitySummary,
  type InlineChatGitExec
} from './inline-chat-repo-identity'

const GIT_AVAILABLE = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

const describeWithGit = GIT_AVAILABLE ? describe : describe.skip

const tempRoots: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempRoots.push(dir)
  return dir
}

function cleanGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: 'C', LANGUAGE: 'en' }
  delete env.GIT_DIR
  delete env.GIT_WORK_TREE
  delete env.GIT_INDEX_FILE
  return env
}

function runGit(args: string[], cwd: string): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Test User',
      '-c',
      'user.email=test@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args
    ],
    { cwd, encoding: 'utf8', env: cleanGitEnv() }
  ).trim()
}

function initRepoWithCommit(
  dir: string,
  options: { branch?: string; files?: Record<string, string> } = {}
): string {
  const branch = options.branch ?? 'main'
  mkdirSync(dir, { recursive: true })
  runGit(['init'], dir)
  runGit(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], dir)
  const files = options.files ?? { 'README.md': '# test\n' }
  for (const [relPath, content] of Object.entries(files)) {
    const absPath = join(dir, ...relPath.split('/'))
    mkdirSync(join(absPath, '..'), { recursive: true })
    writeFileSync(absPath, content, 'utf8')
  }
  runGit(['add', '.'], dir)
  runGit(['commit', '-m', 'initial commit'], dir)
  return runGit(['rev-parse', 'HEAD'], dir)
}

function createDirectoryLink(targetDir: string, linkPath: string): boolean {
  try {
    symlinkSync(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    return true
  } catch {
    return false
  }
}

afterEach(() => {
  invalidateInlineChatRepoIdentityCache()
})

afterAll(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe('parseGitRevParsePaths (Git 2.25-2.30 relative --git-common-dir fallback)', () => {
  it('resolves relative .git, parent ../.git, submodule modules, and worktree paths against cwd', () => {
    expect(parseGitRevParsePaths('/repo\n.git\n', '/repo')).toEqual({
      toplevel: '/repo',
      commonDir: '/repo/.git'
    })

    expect(parseGitRevParsePaths('/repo\n../../.git\n', '/repo/src/nested')).toEqual({
      toplevel: '/repo',
      commonDir: '/repo/.git'
    })

    expect(parseGitRevParsePaths('/super/sub\n../.git/modules/sub\n', '/super/sub')).toEqual({
      toplevel: '/super/sub',
      commonDir: '/super/.git/modules/sub'
    })

    expect(
      parseGitRevParsePaths('C:/work/wt-a\r\n../../main/.git\r\n', 'C:\\work\\wt-a\\src')
    ).toEqual({
      toplevel: 'C:/work/wt-a',
      commonDir: 'C:/work/main/.git'
    })
  })

  it('resolves relative --git-common-dir in WSL UNC and WSL-routed Windows drive execution spaces', () => {
    expect(
      parseGitRevParsePaths(
        '/home/alice/repo\n../.git\n',
        '\\\\wsl.localhost\\Ubuntu\\home\\alice\\repo\\src'
      )
    ).toEqual({
      toplevel: '/home/alice/repo',
      commonDir: '/home/alice/repo/.git'
    })

    expect(
      parseGitRevParsePaths('/mnt/c/Users/Alice/Repo\n../.git\n', 'C:\\Users\\Alice\\Repo\\src')
    ).toEqual({
      toplevel: '/mnt/c/Users/Alice/Repo',
      commonDir: '/mnt/c/Users/Alice/Repo/.git'
    })
  })

  it('rejects incomplete or malformed rev-parse output', () => {
    expect(parseGitRevParsePaths('', '/repo')).toBeNull()
    expect(parseGitRevParsePaths('/repo\n', '/repo')).toBeNull()
    expect(parseGitRevParsePaths('relative/toplevel\n.git\n', '/repo')).toBeNull()
  })
})

describe('normalizeInlineChatRemoteKey & extractInlineChatRemoteKeys', () => {
  it('normalizes HTTPS, HTTP, SSH, SCP, port, trailing slash, case-insensitive host, and .git identically', () => {
    const expected = 'git-remote:github.com/org/repo'
    expect(normalizeInlineChatRemoteKey('https://github.com/org/repo.git')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('https://GITHUB.COM/org/repo.git/')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('http://GitHub.com/org/repo/')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('git@github.com:org/repo.git')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('git@GITHUB.COM:org/repo.GIT')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('ssh://git@github.com/org/repo.git')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('ssh://git@github.com:22/org/repo.git')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('ssh://git@github.com:2222/org/repo/')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('git://github.com/org/repo.git')).toBe(expected)
  })

  it('rejects local filesystem paths and file:// URLs', () => {
    expect(normalizeInlineChatRemoteKey('/tmp/bare.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('../sibling.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('C:\\repos\\bare.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('file:///tmp/bare.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('file://localhost/tmp/bare.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('https://github.com/.git')).toBeNull()
  })

  it('extracts only fetch remotes, handles partial-clone filters, deduplicates, and sorts', () => {
    const stdout = [
      'origin\tgit@github.com:me/project.git (fetch) [blob:none]',
      'origin\tgit@github.com:me/project-push-only.git (push)',
      'upstream\thttps://GITHUB.COM/org/project.git (fetch)',
      'mirror\tssh://git@github.com:22/org/project.git (fetch)',
      'local\t/tmp/local-bare.git (fetch)'
    ].join('\n')

    expect(extractInlineChatRemoteKeys(stdout)).toEqual([
      'git-remote:github.com/me/project',
      'git-remote:github.com/org/project'
    ])
  })
})

describe('normalizeInlineChatIdentityPath platform case & WSL normalization', () => {
  it('folds case on Windows and macOS (with NFC), preserves case on Linux and WSL ext4', () => {
    expect(
      normalizeInlineChatIdentityPath('C:\\Users\\Alice\\Repo\\.git\\', {
        platform: 'win32',
        resolveRealPath: false
      })
    ).toBe('c:/users/alice/repo/.git')

    const nfdMac = '/Users/Alice/Cafe\u0301/Repo/.git/'
    const nfcMac = '/users/alice/caf\u00e9/repo/.git'
    expect(
      normalizeInlineChatIdentityPath(nfdMac, { platform: 'darwin', resolveRealPath: false })
    ).toBe(nfcMac)

    expect(
      normalizeInlineChatIdentityPath('/home/Alice/Repo/.git/', {
        platform: 'linux',
        resolveRealPath: false
      })
    ).toBe('/home/Alice/Repo/.git')

    expect(
      normalizeInlineChatIdentityPath('\\\\wsl$\\Ubuntu\\home\\Alice\\Repo', {
        platform: 'win32',
        resolveRealPath: false
      })
    ).toBe('//wsl.localhost/ubuntu/home/Alice/Repo')

    expect(
      normalizeInlineChatIdentityPath('\\\\wsl.localhost\\UBUNTU\\home\\Alice\\Repo\\', {
        platform: 'win32',
        resolveRealPath: false
      })
    ).toBe('//wsl.localhost/ubuntu/home/Alice/Repo')

    expect(
      normalizeInlineChatIdentityPath('\\\\wsl.localhost\\Ubuntu\\mnt\\C\\Users\\Alice\\Repo', {
        platform: 'win32',
        resolveRealPath: false
      })
    ).toBe('//wsl.localhost/ubuntu/mnt/c/users/alice/repo')
  })
})

describe('transient failure safety & Git < 2.31 end-to-end resolution', () => {
  it('returns unavailable without local:: fallback and never caches transient failures', async () => {
    const dir = makeTempDir('ic-t1-5-transient-')
    let attempt = 0
    const gitExec: InlineChatGitExec = async (args) => {
      if (args[0] === 'rev-parse') {
        attempt += 1
        if (attempt === 1) {
          throw new WslGitSkippedError('Ubuntu', 'distro-stopped')
        }
        if (attempt === 2) {
          throw new GitCommandTimeoutError(5000)
        }
        if (attempt === 3) {
          throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })
        }
        if (attempt === 4) {
          throw Object.assign(new Error('fatal: detected dubious ownership in repository'), {
            stderr: 'fatal: detected dubious ownership in repository'
          })
        }
        return { stdout: `${dir.replace(/\\/g, '/')}\n.git\n`, stderr: '' }
      }
      if (args[0] === 'remote') {
        return { stdout: 'origin\thttps://github.com/org/demo.git (fetch)\n', stderr: '' }
      }
      return { stdout: 'refs/heads/main\0\0commit\n', stderr: '' }
    }

    const resolver = createInlineChatRepoIdentityResolver({ gitExec })

    const wslSkipped = await resolver.resolve(dir)
    expect(wslSkipped).toEqual({ kind: 'unavailable', reason: 'wsl-skipped' })

    const timedOut1 = await resolver.resolve(dir)
    expect(timedOut1).toEqual({ kind: 'unavailable', reason: 'git-timeout' })

    const timedOut2 = await resolver.resolve(dir)
    expect(timedOut2).toEqual({ kind: 'unavailable', reason: 'git-timeout' })

    const gitError = await resolver.resolve(dir)
    expect(gitError).toEqual({ kind: 'unavailable', reason: 'git-error' })

    // Next attempt succeeds (proves none of the transient failures were cached) and never uses local::.
    const recovered = await resolver.resolve(dir)
    expect(recovered.kind).toBe('git')
    if (recovered.kind === 'git') {
      expect(recovered.repoCommonDirKey.startsWith('git:')).toBe(true)
      expect(recovered.repoCommonDirKey).not.toContain('local::')
      expect(recovered.remoteKeys).toEqual(['git-remote:github.com/org/demo'])
      expect(recovered.trunkRef).toBe('refs/heads/main')
    }
    expect(attempt).toBe(5)
  })

  it('returns git-error (not folder or local::) when workspaceKind=git gets not-a-git-repository', async () => {
    const dir = makeTempDir('ic-t1-5-expected-git-')
    const gitExec: InlineChatGitExec = async () => {
      throw Object.assign(
        new Error('fatal: not a git repository (or any of the parent directories): .git'),
        { stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' }
      )
    }

    const result = await resolveInlineChatRepoIdentity(dir, undefined, {
      workspaceKind: 'git',
      gitExec
    })
    expect(result).toEqual({ kind: 'unavailable', reason: 'git-error' })
  })

  it('rethrows caller AbortError without treating it as unavailable', async () => {
    const dir = makeTempDir('ic-t1-5-abort-')
    const controller = new AbortController()
    controller.abort()
    const gitExec: InlineChatGitExec = async () => {
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      throw error
    }

    await expect(
      resolveInlineChatRepoIdentity(dir, undefined, { signal: controller.signal, gitExec })
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('returns unavailable and skips caching when git remote -v fails after rev-parse succeeds', async () => {
    const dir = makeTempDir('ic-t1-5-remote-fail-')
    let remoteCalls = 0
    const gitExec: InlineChatGitExec = async (args) => {
      if (args[0] === 'rev-parse') {
        return { stdout: `${dir.replace(/\\/g, '/')}\n.git\n`, stderr: '' }
      }
      if (args[0] === 'remote') {
        remoteCalls += 1
        if (remoteCalls === 1) {
          throw new GitCommandTimeoutError(5000)
        }
        return { stdout: 'origin\thttps://github.com/org/recovered.git (fetch)\n', stderr: '' }
      }
      return { stdout: 'refs/heads/main\0\0commit\n', stderr: '' }
    }

    const resolver = createInlineChatRepoIdentityResolver({ gitExec })
    expect(await resolver.resolve(dir)).toEqual({ kind: 'unavailable', reason: 'git-timeout' })

    const second = await resolver.resolve(dir)
    expect(second.kind).toBe('git')
    if (second.kind === 'git') {
      expect(second.remoteKeys).toEqual(['git-remote:github.com/org/recovered'])
    }
    expect(remoteCalls).toBe(2)
  })

  it('rejects targetFilePath traversal outside workspaceRoot while accepting in-workspace absolute paths', async () => {
    const dir = makeTempDir('ic-t1-5-boundary-')
    const gitExec: InlineChatGitExec = async (args) => {
      if (args[0] === 'rev-parse') {
        return { stdout: `${dir.replace(/\\/g, '/')}\n.git\n`, stderr: '' }
      }
      return { stdout: '', stderr: '' }
    }

    await expect(resolveInlineChatRepoIdentity(dir, '../escape.ts', { gitExec })).rejects.toThrow()
    await expect(
      resolveInlineChatRepoIdentity(dir, join(dir, '..', 'outside.ts'), { gitExec })
    ).rejects.toThrow()

    const insideAbs = await resolveInlineChatRepoIdentity(
      dir,
      join(dir, 'src', '-special:name.ts'),
      { gitExec }
    )
    expect(insideAbs.kind).toBe('git')
    if (insideAbs.kind === 'git') {
      expect(insideAbs.anchorFilePath).toBe('src/-special:name.ts')
    }
  })

  it('resolves Git < 2.31 relative --git-common-dir and WSL-routed Windows drive paths end-to-end', async () => {
    const gitExec: InlineChatGitExec = async (args) => {
      if (args[0] === 'rev-parse') {
        return { stdout: '/mnt/c/Users/Alice/Super/sub\n../../.git/modules/sub\n', stderr: '' }
      }
      if (args[0] === 'remote') {
        return { stdout: 'origin\tgit@github.com:org/sub.git (fetch)\n', stderr: '' }
      }
      return { stdout: 'refs/remotes/origin/HEAD\0refs/remotes/origin/main\0commit\n', stderr: '' }
    }

    const identity = await resolveInlineChatRepoIdentity(
      'C:\\Users\\Alice\\Super',
      'sub/src/index.ts',
      { wslDistro: 'Ubuntu', gitExec }
    )
    expect(identity).toEqual({
      kind: 'git',
      repoCommonDirKey: 'wsl:Ubuntu::/mnt/c/users/alice/super/.git/modules/sub',
      repoRoot: 'c:/users/alice/super/sub',
      gitCommonDir: '/mnt/c/users/alice/super/.git/modules/sub',
      remoteKeys: ['git-remote:github.com/org/sub'],
      trunkRef: 'refs/remotes/origin/main',
      anchorFilePath: 'src/index.ts',
      wslDistro: 'Ubuntu'
    })
  })
})

describeWithGit(
  'real Git repositories, submodules, worktrees, folders, trunk ref, and caching',
  () => {
    it('assigns files inside a Git submodule to the submodule common-dir and submodule-relative path', async () => {
      const root = makeTempDir('ic-t1-5-submodule-')
      const subOriginDir = join(root, 'sub-origin')
      const superDir = join(root, 'super')

      initRepoWithCommit(subOriginDir, { files: { 'src/module.ts': 'export const sub = 1\n' } })
      initRepoWithCommit(superDir, { files: { 'src/app.ts': 'export const app = 1\n' } })
      runGit(
        ['-c', 'protocol.file.allow=always', 'submodule', 'add', subOriginDir, 'libs/sub'],
        superDir
      )
      runGit(['commit', '-m', 'add submodule'], superDir)

      const superIdentity = await resolveInlineChatRepoIdentity(superDir, 'src/app.ts')
      const subIdentity = await resolveInlineChatRepoIdentity(superDir, 'libs/sub/src/module.ts')
      const deletedInSub = await resolveInlineChatRepoIdentity(
        superDir,
        'libs/sub/deleted-dir/removed.ts'
      )

      expect(superIdentity.kind).toBe('git')
      expect(subIdentity.kind).toBe('git')
      expect(deletedInSub.kind).toBe('git')
      if (
        superIdentity.kind === 'git' &&
        subIdentity.kind === 'git' &&
        deletedInSub.kind === 'git'
      ) {
        expect(superIdentity.anchorFilePath).toBe('src/app.ts')
        expect(subIdentity.anchorFilePath).toBe('src/module.ts')
        expect(deletedInSub.anchorFilePath).toBe('deleted-dir/removed.ts')
        expect(subIdentity.repoCommonDirKey).not.toBe(superIdentity.repoCommonDirKey)
        expect(subIdentity.repoCommonDirKey).toContain('/.git/modules/libs/sub')
        expect(deletedInSub.repoCommonDirKey).toBe(subIdentity.repoCommonDirKey)
      }
    })

    it('shares the exact same repoCommonDirKey and normalized remoteKeys across linked worktrees', async () => {
      const root = makeTempDir('ic-t1-5-worktree-')
      const mainDir = join(root, 'main-repo')
      const linkedDir = join(root, 'linked-wt')

      initRepoWithCommit(mainDir, { files: { 'src/file.ts': 'export const x = 1\n' } })
      runGit(['remote', 'add', 'origin', 'git@github.com:Me/Demo.git'], mainDir)
      runGit(['remote', 'add', 'upstream', 'https://GITHUB.COM/Org/Demo.git/'], mainDir)
      runGit(['remote', 'add', 'dup-ssh', 'ssh://git@github.com:22/Org/Demo.git'], mainDir)
      runGit(['worktree', 'add', '-b', 'feat-wt', linkedDir], mainDir)

      const mainIdentity = await resolveInlineChatRepoIdentity(mainDir, 'src/file.ts')
      const linkedIdentity = await resolveInlineChatRepoIdentity(linkedDir, 'src/file.ts')

      expect(mainIdentity.kind).toBe('git')
      expect(linkedIdentity.kind).toBe('git')
      if (mainIdentity.kind === 'git' && linkedIdentity.kind === 'git') {
        expect(linkedIdentity.repoCommonDirKey).toBe(mainIdentity.repoCommonDirKey)
        expect(linkedIdentity.remoteKeys).toEqual([
          'git-remote:github.com/Me/Demo',
          'git-remote:github.com/Org/Demo'
        ])
        expect(mainIdentity.remoteKeys).toEqual(linkedIdentity.remoteKeys)
        expect(linkedIdentity.repoRoot).not.toBe(mainIdentity.repoRoot)
        expect(toInlineChatRepoIdentitySummary(linkedIdentity)).toEqual({
          kind: 'git',
          repoCommonDirKey: mainIdentity.repoCommonDirKey,
          remoteKeys: mainIdentity.remoteKeys
        })
      }
    })

    it('normalizes symlinked and mixed-case paths to the exact same repoCommonDirKey', async () => {
      const root = makeTempDir('ic-t1-5-case-link-')
      const realDir = join(root, 'MyMixedCaseRepo')
      const linkDir = join(root, 'RepoSymlink')

      initRepoWithCommit(realDir, { files: { 'src/index.ts': 'export {}\n' } })

      const canonicalIdentity = await resolveInlineChatRepoIdentity(realDir, 'src/index.ts')
      expect(canonicalIdentity.kind).toBe('git')

      if (process.platform === 'win32' || process.platform === 'darwin') {
        const altCaseDir = join(root, 'mymixedcaserepo')
        const altCaseIdentity = await resolveInlineChatRepoIdentity(altCaseDir, 'src/index.ts')
        expect(altCaseIdentity.kind).toBe('git')
        if (canonicalIdentity.kind === 'git' && altCaseIdentity.kind === 'git') {
          expect(altCaseIdentity.repoCommonDirKey).toBe(canonicalIdentity.repoCommonDirKey)
        }
      }

      if (createDirectoryLink(realDir, linkDir)) {
        const linkedIdentity = await resolveInlineChatRepoIdentity(linkDir, 'src/index.ts')
        expect(linkedIdentity.kind).toBe('git')
        if (canonicalIdentity.kind === 'git' && linkedIdentity.kind === 'git') {
          expect(linkedIdentity.repoCommonDirKey).toBe(canonicalIdentity.repoCommonDirKey)
          expect(linkedIdentity.anchorFilePath).toBe('src/index.ts')
        }
      }
    })

    it('resolves non-Git folder workspaces, nested Git repos inside folders, and corrupt .git safely', async () => {
      const folderDir = makeTempDir('ic-t1-5-folder-')
      mkdirSync(join(folderDir, 'docs'), { recursive: true })
      writeFileSync(join(folderDir, 'docs', 'notes.md'), '# Notes\n', 'utf8')

      const nestedGitDir = join(folderDir, 'nested-repo')
      initRepoWithCommit(nestedGitDir, { files: { 'pkg/mod.ts': 'export const n = 1\n' } })

      const folderIdentity = await resolveInlineChatRepoIdentity(folderDir, 'docs/notes.md', {
        workspaceKind: 'folder'
      })
      const expectedRoot = normalizeInlineChatIdentityPath(folderDir)
      expect(folderIdentity).toEqual({
        kind: 'folder',
        repoCommonDirKey: `folder:${expectedRoot}`,
        repoRoot: expectedRoot,
        remoteKeys: [],
        trunkRef: null,
        anchorFilePath: 'docs/notes.md'
      })

      const nestedIdentity = await resolveInlineChatRepoIdentity(
        folderDir,
        'nested-repo/pkg/mod.ts',
        { workspaceKind: 'folder' }
      )
      expect(nestedIdentity.kind).toBe('git')
      if (nestedIdentity.kind === 'git') {
        expect(nestedIdentity.anchorFilePath).toBe('pkg/mod.ts')
        expect(nestedIdentity.repoCommonDirKey).toBe(
          `git:${normalizeInlineChatIdentityPath(join(nestedGitDir, '.git'))}`
        )
      }

      const corruptDir = makeTempDir('ic-t1-5-corrupt-')
      writeFileSync(join(corruptDir, '.git'), 'gitdir: ./missing-git-dir\n', 'utf8')
      const corruptIdentity = await resolveInlineChatRepoIdentity(corruptDir)
      expect(corruptIdentity).toEqual({ kind: 'unavailable', reason: 'git-error' })

      const corruptFolderGitDir = makeTempDir('ic-t1-5-corrupt-dir-')
      mkdirSync(join(corruptFolderGitDir, '.git'), { recursive: true })
      mkdirSync(join(corruptFolderGitDir, 'src'), { recursive: true })
      const corruptDirIdentity = await resolveInlineChatRepoIdentity(
        corruptFolderGitDir,
        'src/file.ts'
      )
      expect(corruptDirIdentity).toEqual({ kind: 'unavailable', reason: 'git-error' })
    })

    it('resolves trunk ref in strict priority order: worktreeBaseRef -> origin/HEAD -> upstream/HEAD -> main -> master -> null', async () => {
      const repoDir = makeTempDir('ic-t1-5-trunk-')
      const headSha = initRepoWithCommit(repoDir, { branch: 'custom-only' })

      // 6. Neither configured ref, remote HEAD, main, nor master exists -> null
      expect(await resolveTrunkRef(repoDir)).toBeNull()

      // 5. Local refs/heads/master
      runGit(['update-ref', 'refs/heads/master', headSha], repoDir)
      expect(await resolveTrunkRef(repoDir)).toBe('refs/heads/master')

      // 4. Local refs/heads/main beats master
      runGit(['update-ref', 'refs/heads/main', headSha], repoDir)
      expect(await resolveTrunkRef(repoDir)).toBe('refs/heads/main')

      // 3. refs/remotes/upstream/HEAD beats local main/master
      runGit(['update-ref', 'refs/remotes/upstream/trunk', headSha], repoDir)
      runGit(['symbolic-ref', 'refs/remotes/upstream/HEAD', 'refs/remotes/upstream/trunk'], repoDir)
      expect(await resolveTrunkRef(repoDir)).toBe('refs/remotes/upstream/trunk')

      // 2. refs/remotes/origin/HEAD beats upstream/HEAD
      runGit(['update-ref', 'refs/remotes/origin/develop', headSha], repoDir)
      runGit(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop'], repoDir)
      expect(await resolveTrunkRef(repoDir)).toBe('refs/remotes/origin/develop')

      // 1. Configured worktreeBaseRef (short local, short remote, and full refs/*) beats origin/HEAD
      runGit(['update-ref', 'refs/heads/release-base', headSha], repoDir)
      runGit(['update-ref', 'refs/remotes/origin/release-v2', headSha], repoDir)
      expect(await resolveTrunkRef(repoDir, { worktreeBaseRef: 'release-base' })).toBe(
        'refs/heads/release-base'
      )
      expect(await resolveTrunkRef(repoDir, { worktreeBaseRef: 'origin/release-v2' })).toBe(
        'refs/remotes/origin/release-v2'
      )
      expect(await resolveTrunkRef(repoDir, { worktreeBaseRef: 'refs/heads/custom-only' })).toBe(
        'refs/heads/custom-only'
      )

      // Missing or non-branch (tag) worktreeBaseRef falls through to origin/HEAD
      runGit(['tag', 'v1.0.0', headSha], repoDir)
      expect(await resolveTrunkRef(repoDir, { worktreeBaseRef: 'nonexistent-branch' })).toBe(
        'refs/remotes/origin/develop'
      )
      expect(await resolveTrunkRef(repoDir, { worktreeBaseRef: 'refs/tags/v1.0.0' })).toBe(
        'refs/remotes/origin/develop'
      )
    })

    it('caches per workspace, refreshes automatically when .git/config changes, and supports targeted invalidation', async () => {
      const repoDir = makeTempDir('ic-t1-5-cache-')
      initRepoWithCommit(repoDir, {
        files: { 'src/a.ts': 'export const a = 1\n', 'lib/b.ts': 'export const b = 2\n' }
      })

      let gitCalls = 0
      const countingGitExec: InlineChatGitExec = (args, options) => {
        gitCalls += 1
        return gitExecFileAsync(args, options)
      }
      const resolver = createInlineChatRepoIdentityResolver({ gitExec: countingGitExec })

      const first = await resolver.resolve(repoDir, 'src/a.ts')
      expect(first.kind).toBe('git')
      const callsAfterFirst = gitCalls
      expect(callsAfterFirst).toBeGreaterThan(0)

      // Opening another file in another directory hits the cached workspace repo with zero extra Git calls.
      const second = await resolver.resolve(repoDir, 'lib/b.ts')
      expect(second.kind).toBe('git')
      if (second.kind === 'git') {
        expect(second.anchorFilePath).toBe('lib/b.ts')
        expect(second.remoteKeys).toEqual([])
      }
      expect(gitCalls).toBe(callsAfterFirst)

      // Adding a remote modifies .git/config -> cache refreshes automatically without manual invalidation.
      runGit(['remote', 'add', 'origin', 'https://github.com/org/cached-refresh.git'], repoDir)
      const third = await resolver.resolve(repoDir, 'src/a.ts')
      expect(third.kind).toBe('git')
      if (third.kind === 'git') {
        expect(third.remoteKeys).toEqual(['git-remote:github.com/org/cached-refresh'])
      }
      expect(gitCalls).toBeGreaterThan(callsAfterFirst)

      const callsBeforeInvalidate = gitCalls
      resolver.invalidate(repoDir)
      await resolver.resolve(repoDir, 'src/a.ts')
      expect(gitCalls).toBeGreaterThan(callsBeforeInvalidate)
    })
  }
)
