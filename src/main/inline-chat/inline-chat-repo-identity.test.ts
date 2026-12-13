import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, describe, expect, it } from 'vitest'
import { resolveRealPathSync } from '../../shared/file-access/real-path-sync'
import { uncRouteKey } from '../../shared/file-access/wsl-paths'
import { GitCommandTimeoutError } from '../../shared/git/commands/git-command-timeout'
import { gitExecFileAsync } from '../git/command-runner/git-exec-file'
import { WslGitSkippedError } from '../git/command-runner/host-routing/local-git-runtime-route'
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
  it('resolves 3-line (--show-prefix) and 2-line relative common-dir paths including symlinked subdirs', () => {
    expect(parseGitRevParsePaths('/repo\n.git\n\n', '/repo')).toEqual({
      toplevel: '/repo',
      commonDir: '/repo/.git'
    })

    // Symlinked subdir: logical cwd has depth 1, real --show-prefix has depth 2.
    expect(parseGitRevParsePaths('/repo\n../../.git\ndeep/nested/\n', '/repo/link-nested')).toEqual(
      {
        toplevel: '/repo',
        commonDir: '/repo/.git'
      }
    )

    expect(parseGitRevParsePaths('/super/sub\n../.git/modules/sub\n\n', '/super/sub')).toEqual({
      toplevel: '/super/sub',
      commonDir: '/super/.git/modules/sub'
    })

    expect(
      parseGitRevParsePaths('C:/work/wt-a\r\n../../main/.git\r\nsrc/\r\n', 'C:\\work\\wt-a\\src')
    ).toEqual({
      toplevel: 'C:/work/wt-a',
      commonDir: 'C:/work/main/.git'
    })
  })

  it('resolves WSL UNC and WSL drive paths containing a segment matching the Windows drive letter', () => {
    expect(
      parseGitRevParsePaths(
        '/home/alice/repo\n../.git\n',
        '\\\\wsl.localhost\\Ubuntu\\home\\alice\\repo\\src'
      )
    ).toEqual({
      toplevel: '/home/alice/repo',
      commonDir: '/home/alice/repo/.git'
    })

    // Regression: C:\Users\Alice\c\repo\src must not double-match the inner `c` directory.
    expect(
      parseGitRevParsePaths(
        '/mnt/c/Users/Alice/c/repo\n../.git\n',
        'C:\\Users\\Alice\\c\\repo\\src'
      )
    ).toEqual({
      toplevel: '/mnt/c/Users/Alice/c/repo',
      commonDir: '/mnt/c/Users/Alice/c/repo/.git'
    })

    expect(
      parseGitRevParsePaths(
        '/drives/c/Users/Alice/c/repo\n../.git\n',
        'C:\\Users\\Alice\\c\\repo\\src'
      )
    ).toEqual({
      toplevel: '/drives/c/Users/Alice/c/repo',
      commonDir: '/drives/c/Users/Alice/c/repo/.git'
    })
  })

  it('rejects incomplete or malformed rev-parse output', () => {
    expect(parseGitRevParsePaths('', '/repo')).toBeNull()
    expect(parseGitRevParsePaths('/repo\n', '/repo')).toBeNull()
    expect(parseGitRevParsePaths('relative/toplevel\n.git\n', '/repo')).toBeNull()
  })
})

describe('normalizeInlineChatRemoteKey & extractInlineChatRemoteKeys', () => {
  it('normalizes HTTPS, HTTP, SSH, SCP, IPv6, credentials, ports, trailing slash, and .git identically', () => {
    const expected = 'git-remote:github.com/org/repo'
    expect(normalizeInlineChatRemoteKey('https://github.com/org/repo.git')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('https://user:secret_token@github.com/org/repo.git')).toBe(
      expected
    )
    expect(normalizeInlineChatRemoteKey('https://GITHUB.COM/org/repo.git/')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('http://GitHub.com/org/repo/')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('git@github.com:org/repo.git')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('user:secret_token@github.com:org/repo.git')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('git@GITHUB.COM:org/repo.GIT')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('ssh://git@github.com/org/repo.git')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('ssh://git@github.com:22/org/repo.git')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('ssh://git@github.com:2222/org/repo/')).toBe(expected)
    expect(normalizeInlineChatRemoteKey('git://github.com/org/repo.git')).toBe(expected)

    const ipv6Expected = 'git-remote:[2001:db8::1]/org/repo'
    expect(normalizeInlineChatRemoteKey('git@[2001:db8::1]:org/repo.git')).toBe(ipv6Expected)
    expect(normalizeInlineChatRemoteKey('git@[2001:0DB8::1]:org/repo.git')).toBe(ipv6Expected)
    expect(normalizeInlineChatRemoteKey('[2001:db8::1]:org/repo.git')).toBe(ipv6Expected)
    expect(normalizeInlineChatRemoteKey('ssh://git@[2001:db8::1]:2222/org/repo.git')).toBe(
      ipv6Expected
    )
  })

  it('rejects local paths, single-colon schemes, and residual @ in host or path', () => {
    expect(normalizeInlineChatRemoteKey('/tmp/bare.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('/tmp/dir:1/bare.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('./dir:1/bare.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('foo/bar:baz.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('../sibling.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('C:\\repos\\bare.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('C:relative/bare.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('file:/tmp/bare.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('file:///tmp/bare.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('file://localhost/tmp/bare.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('https://github.com/.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('git@github.com:org/bad@repo.git')).toBeNull()
    expect(normalizeInlineChatRemoteKey('https://github.com/org/bad@repo.git')).toBeNull()
  })

  it('extracts only fetch remotes, handles partial-clone filters, deduplicates, and sorts', () => {
    const stdout = [
      'origin\tgit@github.com:me/project.git (fetch) [blob:none]',
      'origin\tgit@github.com:me/project-push-only.git (push)',
      'upstream\thttps://GITHUB.COM/org/project.git (fetch)',
      'mirror\tssh://git@github.com:22/org/project.git (fetch)',
      'local\t./dir:1/local-bare.git (fetch)'
    ].join('\n')

    expect(extractInlineChatRemoteKeys(stdout)).toEqual([
      'git-remote:github.com/me/project',
      'git-remote:github.com/org/project'
    ])
  })
})

describe('normalizeInlineChatIdentityPath platform, Unicode, and WSL edge cases', () => {
  it('folds case on Windows and macOS (with NFC), preserves Linux/WSL ext4, and collapses WSL dots', async () => {
    expect(
      await normalizeInlineChatIdentityPath('C:\\Users\\Alice\\Repo\\.git\\', {
        platform: 'win32',
        resolveRealPath: false
      })
    ).toBe('c:/users/alice/repo/.git')

    expect(
      await normalizeInlineChatIdentityPath('/Users/Alice/Cafe\u0301/Repo/.git/', {
        platform: 'darwin',
        resolveRealPath: false
      })
    ).toBe('/users/alice/caf\u00e9/repo/.git')

    expect(
      await normalizeInlineChatIdentityPath('/home/Alice/Repo/.git/', {
        platform: 'linux',
        resolveRealPath: false
      })
    ).toBe('/home/Alice/Repo/.git')

    expect(
      await normalizeInlineChatIdentityPath('\\\\wsl$\\Ubuntu\\home\\Alice\\tmp\\..\\Repo//', {
        platform: 'win32',
        resolveRealPath: false
      })
    ).toBe('//wsl.localhost/ubuntu/home/Alice/Repo')

    expect(
      await normalizeInlineChatIdentityPath(
        '\\\\wsl.localhost\\Ubuntu\\mnt\\C\\Users\\Alice\\Repo',
        {
          platform: 'win32',
          resolveRealPath: false
        }
      )
    ).toBe('//wsl.localhost/ubuntu/mnt/c/users/alice/repo')
  })

  it('slices anchorFilePath by segment count when Unicode case folding changes UTF-16 length', async () => {
    const gitExec: InlineChatGitExec = (args) => {
      if (args[0] === 'rev-parse') {
        return Promise.resolve({ stdout: '/Users/\u0130stanbul/Repo\n.git\n\n', stderr: '' })
      }
      return Promise.resolve({ stdout: '', stderr: '' })
    }

    const identity = await resolveInlineChatRepoIdentity(
      '/users/i\u0307stanbul/repo',
      '/Users/\u0130stanbul/Repo/src/app.ts',
      { platform: 'darwin', gitExec }
    )
    expect(identity.kind).toBe('git')
    if (identity.kind === 'git') {
      expect(identity.anchorFilePath).toBe('src/app.ts')
    }
  })
})

describe('transient failure safety, WSL routing/caching, and in-flight coalescing', () => {
  it('returns unavailable without local:: fallback, separates maxBuffer/SIGKILL, and never caches failures', async () => {
    const dir = makeTempDir('ic-t1-5-transient-')
    let attempt = 0
    const gitExec: InlineChatGitExec = (args) => {
      if (args[0] === 'rev-parse') {
        attempt += 1
        if (attempt === 1) {
          return Promise.reject(new WslGitSkippedError('Ubuntu', 'distro-stopped'))
        }
        if (attempt === 2) {
          return Promise.reject(new GitCommandTimeoutError(5000))
        }
        if (attempt === 3) {
          return Promise.reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))
        }
        if (attempt === 4) {
          return Promise.reject(
            Object.assign(new Error('maxBuffer'), {
              code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
              killed: true
            })
          )
        }
        if (attempt === 5) {
          return Promise.reject(
            Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL' })
          )
        }
        return Promise.resolve({ stdout: `${dir.replace(/\\/g, '/')}\n.git\n\n`, stderr: '' })
      }
      if (args[0] === 'remote') {
        return Promise.resolve({
          stdout: 'origin\thttps://github.com/org/demo.git (fetch)\n',
          stderr: ''
        })
      }
      return Promise.resolve({ stdout: 'refs/heads/main\0\0commit\n', stderr: '' })
    }

    const resolver = createInlineChatRepoIdentityResolver({ gitExec })
    expect(await resolver.resolve(dir)).toEqual({ kind: 'unavailable', reason: 'wsl-skipped' })
    expect(await resolver.resolve(dir)).toEqual({ kind: 'unavailable', reason: 'git-timeout' })
    expect(await resolver.resolve(dir)).toEqual({ kind: 'unavailable', reason: 'git-timeout' })
    expect(await resolver.resolve(dir)).toEqual({ kind: 'unavailable', reason: 'git-error' })
    expect(await resolver.resolve(dir)).toEqual({ kind: 'unavailable', reason: 'git-error' })

    const recovered = await resolver.resolve(dir)
    expect(recovered.kind).toBe('git')
    if (recovered.kind === 'git') {
      expect(recovered.repoCommonDirKey.startsWith('git:')).toBe(true)
      expect(recovered.repoCommonDirKey).not.toContain('local::')
      expect(recovered.remoteKeys).toEqual(['git-remote:github.com/org/demo'])
      expect(recovered.trunkRef).toBe('refs/heads/main')
    }
    expect(attempt).toBe(6)
  })

  it('returns git-error when workspaceKind=git gets not-a-git-repo and rethrows caller AbortError', async () => {
    const dir = makeTempDir('ic-t1-5-expected-git-')
    const notRepoExec: InlineChatGitExec = () =>
      Promise.reject(
        Object.assign(
          new Error('fatal: not a git repository (or any of the parent directories): .git'),
          { stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' }
        )
      )
    expect(
      await resolveInlineChatRepoIdentity(dir, undefined, {
        workspaceKind: 'git',
        gitExec: notRepoExec
      })
    ).toEqual({ kind: 'unavailable', reason: 'git-error' })

    const controller = new AbortController()
    controller.abort()
    const abortExec: InlineChatGitExec = () => {
      const error = new Error('The operation was aborted')
      error.name = 'AbortError'
      return Promise.reject(error)
    }
    await expect(
      resolveInlineChatRepoIdentity(dir, undefined, {
        signal: controller.signal,
        gitExec: abortExec
      })
    ).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('normalizes WSL distro precedence/case, handles custom automount and uppercase /mnt/C, and keeps native UNC repoRoot', async () => {
    const observedDistros: (string | undefined)[] = []
    const gitExec: InlineChatGitExec = (args, opts) => {
      observedDistros.push(opts.wslDistro)
      if (args[0] === 'rev-parse') {
        return Promise.resolve({
          stdout: '/drives/c/Users/Alice/Super/sub\n../../.git/modules/sub\nsrc/\n',
          stderr: ''
        })
      }
      if (args[0] === 'remote') {
        return Promise.resolve({
          stdout: 'origin\tgit@github.com:org/sub.git (fetch)\n',
          stderr: ''
        })
      }
      return Promise.resolve({
        stdout: 'refs/remotes/origin/HEAD\0refs/remotes/origin/main\0commit\n',
        stderr: ''
      })
    }

    const driveIdentity = await resolveInlineChatRepoIdentity(
      'C:\\Users\\Alice\\Super',
      'sub/src/index.ts',
      { wslDistro: 'Ubuntu', gitExec }
    )
    expect(driveIdentity).toEqual({
      kind: 'git',
      repoCommonDirKey: 'wsl:ubuntu::/drives/c/users/alice/super/.git/modules/sub',
      repoRoot: 'C:\\Users\\Alice\\Super\\sub',
      gitCommonDir: '/drives/c/users/alice/super/.git/modules/sub',
      remoteKeys: ['git-remote:github.com/org/sub'],
      trunkRef: 'refs/remotes/origin/main',
      anchorFilePath: 'src/index.ts',
      wslDistro: 'Ubuntu'
    })
    expect(observedDistros).toEqual(['Ubuntu', 'Ubuntu', 'Ubuntu'])

    // UNC distro takes precedence over explicit wslDistro and preserves \\wsl.localhost\... for uncRouteKey.
    const uncObservedDistros: (string | undefined)[] = []
    const uncExec: InlineChatGitExec = (args, opts) => {
      uncObservedDistros.push(opts.wslDistro)
      if (args[0] === 'rev-parse') {
        return Promise.resolve({ stdout: '/mnt/c/Users/Alice/Repo\n../.git\nsrc/\n', stderr: '' })
      }
      return Promise.resolve({ stdout: '', stderr: '' })
    }
    const uncIdentity = await resolveInlineChatRepoIdentity(
      '\\\\wsl.localhost\\Debian\\mnt\\C\\Users\\Alice\\Repo',
      'src/app.ts',
      { wslDistro: 'WrongDistro', gitExec: uncExec }
    )
    expect(uncIdentity.kind).toBe('git')
    if (uncIdentity.kind === 'git') {
      expect(uncIdentity.repoCommonDirKey).toBe('wsl:debian::/mnt/c/users/alice/repo/.git')
      expect(uncIdentity.repoRoot).toBe('\\\\wsl.localhost\\Debian\\mnt\\c\\Users\\Alice\\Repo')
      expect(uncRouteKey(uncIdentity.repoRoot)).toBe('wsl:debian')
      expect(uncIdentity.anchorFilePath).toBe('src/app.ts')
      expect(uncIdentity.wslDistro).toBe('Debian')
    }
    expect(uncObservedDistros).toEqual(['Debian', 'Debian', 'Debian'])
  })

  it('walks up WSL UNC dash missing-dir errors and caches folder results under pre-walk-up subdir', async () => {
    let calls = 0
    const gitExec: InlineChatGitExec = (_args, opts) => {
      calls += 1
      if (opts.cwd.endsWith('\\deleted')) {
        return Promise.reject(
          Object.assign(new Error("can't cd to /home/alice/notes/deleted"), {
            stderr: "/bin/sh: 1: cd: can't cd to /home/alice/notes/deleted\n"
          })
        )
      }
      return Promise.reject(
        Object.assign(
          new Error('fatal: not a git repository (or any of the parent directories): .git'),
          { stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' }
        )
      )
    }

    const resolver = createInlineChatRepoIdentityResolver({ gitExec })
    const ws = '\\\\wsl.localhost\\Ubuntu\\home\\alice\\notes'
    const first = await resolver.resolve(ws, 'deleted/a.md')
    expect(first).toEqual({
      kind: 'folder',
      repoCommonDirKey: 'folder://wsl.localhost/ubuntu/home/alice/notes',
      repoRoot: '\\\\wsl.localhost\\Ubuntu\\home\\alice\\notes',
      remoteKeys: [],
      trunkRef: null,
      anchorFilePath: 'deleted/a.md'
    })
    expect(calls).toBe(2)

    // Second file in the same deleted subdir hits the cached pre-walk-up entry with 0 extra Git calls.
    const second = await resolver.resolve(ws, 'deleted/b.md')
    expect(second.kind).toBe('folder')
    if (second.kind === 'folder') {
      expect(second.anchorFilePath).toBe('deleted/b.md')
    }
    expect(calls).toBe(2)
  })

  it('coalesces concurrent cold-cache probes for files in the same directory', async () => {
    const dir = makeTempDir('ic-t1-5-coalesce-')
    let revParseCalls = 0
    let markRevParseStarted!: () => void
    const revParseStarted = new Promise<void>((resolve) => {
      markRevParseStarted = resolve
    })
    let releaseRevParse!: () => void
    const revParseGate = new Promise<void>((resolve) => {
      releaseRevParse = resolve
    })
    const gitExec: InlineChatGitExec = (args) => {
      if (args[0] === 'rev-parse') {
        revParseCalls += 1
        markRevParseStarted()
        return revParseGate.then(() => ({
          stdout: `${dir.replace(/\\/g, '/')}\n.git\n\n`,
          stderr: ''
        }))
      }
      return Promise.resolve({ stdout: '', stderr: '' })
    }

    const resolver = createInlineChatRepoIdentityResolver({ gitExec })
    const firstPromise = resolver.resolve(dir, 'src/a.ts')
    const secondPromise = resolver.resolve(dir, 'src/b.ts')
    await revParseStarted
    releaseRevParse()
    const [first, second] = await Promise.all([firstPromise, secondPromise])

    expect(revParseCalls).toBe(1)
    expect(first.kind).toBe('git')
    expect(second.kind).toBe('git')
    if (first.kind === 'git' && second.kind === 'git') {
      expect(first.anchorFilePath).toBe('src/a.ts')
      expect(second.anchorFilePath).toBe('src/b.ts')
    }
  })

  it('does not coalesce concurrent nested folder workspaces sharing the same probeDir', async () => {
    const parentDir = makeTempDir('ic-nested-folder-')
    const subDir = join(parentDir, 'sub')
    mkdirSync(subDir, { recursive: true })
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let calls = 0
    const gitExec: InlineChatGitExec = async () => {
      calls += 1
      await gate
      throw Object.assign(
        new Error('fatal: not a git repository (or any of the parent directories): .git'),
        { stderr: 'fatal: not a git repository (or any of the parent directories): .git\n' }
      )
    }

    const resolver = createInlineChatRepoIdentityResolver({ gitExec })
    const parentPromise = resolver.resolve(parentDir, 'sub/a.ts', { useCache: true })
    const subPromise = resolver.resolve(subDir, 'a.ts', { useCache: true })
    release()
    const [parentIdentity, subIdentity] = await Promise.all([parentPromise, subPromise])

    expect(calls).toBe(2)
    expect(parentIdentity.kind).toBe('folder')
    expect(subIdentity.kind).toBe('folder')
    if (parentIdentity.kind === 'folder' && subIdentity.kind === 'folder') {
      expect(parentIdentity.repoCommonDirKey).not.toBe(subIdentity.repoCommonDirKey)
      expect(parentIdentity.anchorFilePath).toBe('sub/a.ts')
      expect(subIdentity.anchorFilePath).toBe('a.ts')

      // Subsequent cached lookup under parentDir must not hit subDir's cached folder entry.
      const parentCached = await resolver.resolve(parentDir, 'sub/b.ts', { useCache: true })
      expect(calls).toBe(2)
      expect(parentCached.kind).toBe('folder')
      if (parentCached.kind === 'folder') {
        expect(parentCached.repoCommonDirKey).toBe(parentIdentity.repoCommonDirKey)
        expect(parentCached.anchorFilePath).toBe('sub/b.ts')
      }
    }
  })

  it('rejects targetFilePath traversal outside workspaceRoot while accepting in-workspace absolute paths', async () => {
    const dir = makeTempDir('ic-t1-5-boundary-')
    const gitExec: InlineChatGitExec = (args) =>
      args[0] === 'rev-parse'
        ? Promise.resolve({ stdout: `${dir.replace(/\\/g, '/')}\n.git\n\n`, stderr: '' })
        : Promise.resolve({ stdout: '', stderr: '' })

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
})

describeWithGit(
  'real Git repositories, submodules, worktrees, symlinks, folders, trunk ref, and caching',
  () => {
    it('assigns submodule files to submodule common-dir and evicts stale cache when submodule .git is removed', async () => {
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

        // Removing libs/sub/.git must evict the stale submodule cache and fall back to superproject.
        rmSync(join(superDir, 'libs', 'sub', '.git'), { force: true })
        const afterRemoval = await resolveInlineChatRepoIdentity(superDir, 'libs/sub/src/module.ts')
        expect(afterRemoval.kind).toBe('git')
        if (afterRemoval.kind === 'git') {
          expect(afterRemoval.repoCommonDirKey).toBe(superIdentity.repoCommonDirKey)
          expect(afterRemoval.anchorFilePath).toBe('libs/sub/src/module.ts')
        }
      }
    })

    it('prevents a symlinked external repo inside workspaceRoot from poisoning the workspace cache', async () => {
      const root = makeTempDir('ic-t1-5-ext-link-')
      const wsDir = join(root, 'workspace-repo')
      const externalDir = join(root, 'external-repo')

      initRepoWithCommit(wsDir, { files: { 'src/local.ts': 'export const local = 1\n' } })
      initRepoWithCommit(externalDir, { files: { 'pkg/ext.ts': 'export const ext = 2\n' } })

      const linkPath = join(wsDir, 'ext-link')
      if (!createDirectoryLink(externalDir, linkPath)) {
        return
      }

      const extIdentity = await resolveInlineChatRepoIdentity(wsDir, 'ext-link/pkg/ext.ts')
      const localIdentity = await resolveInlineChatRepoIdentity(wsDir, 'src/local.ts')

      expect(extIdentity.kind).toBe('git')
      expect(localIdentity.kind).toBe('git')
      if (extIdentity.kind === 'git' && localIdentity.kind === 'git') {
        expect(extIdentity.repoCommonDirKey).toBe(
          `git:${await normalizeInlineChatIdentityPath(join(externalDir, '.git'))}`
        )
        expect(extIdentity.anchorFilePath).toBe('pkg/ext.ts')
        expect(localIdentity.repoCommonDirKey).toBe(
          `git:${await normalizeInlineChatIdentityPath(join(wsDir, '.git'))}`
        )
        expect(localIdentity.anchorFilePath).toBe('src/local.ts')
      }
    })

    it('shares repoCommonDirKey/remoteKeys across linked worktrees and invalidates sibling worktrees together', async () => {
      const root = makeTempDir('ic-t1-5-worktree-')
      const mainDir = join(root, 'main-repo')
      const linkedDir = join(root, 'linked-wt')

      initRepoWithCommit(mainDir, { files: { 'src/file.ts': 'export const x = 1\n' } })
      runGit(['remote', 'add', 'origin', 'git@github.com:Me/Demo.git'], mainDir)
      runGit(['remote', 'add', 'upstream', 'https://GITHUB.COM/Org/Demo.git/'], mainDir)
      runGit(['remote', 'add', 'dup-ssh', 'ssh://git@github.com:22/Org/Demo.git'], mainDir)
      runGit(['worktree', 'add', '-b', 'feat-wt', linkedDir], mainDir)

      let gitCalls = 0
      const resolver = createInlineChatRepoIdentityResolver({
        gitExec: (args, opts) => {
          gitCalls += 1
          return gitExecFileAsync(args, opts)
        }
      })

      const mainIdentity = await resolver.resolve(mainDir, 'src/file.ts')
      const linkedIdentity = await resolver.resolve(linkedDir, 'src/file.ts')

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

      // Invalidating linkedDir must also evict sibling mainDir sharing the same gitCommonDir.
      const callsBeforeInvalidate = gitCalls
      resolver.invalidate(linkedDir)
      await resolver.resolve(mainDir, 'src/file.ts')
      expect(gitCalls).toBeGreaterThan(callsBeforeInvalidate)
    })

    it('normalizes symlinked, symlinked-subdir, and mixed-case paths to the exact same repoCommonDirKey', async () => {
      const root = makeTempDir('ic-t1-5-case-link-')
      const realDir = join(root, 'MyMixedCaseRepo')
      const linkDir = join(root, 'RepoSymlink')

      initRepoWithCommit(realDir, {
        files: { 'src/index.ts': 'export {}\n', 'deep/nested/file.ts': 'export const d = 1\n' }
      })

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

      const subLink = join(realDir, 'link-nested')
      if (createDirectoryLink(join(realDir, 'deep', 'nested'), subLink)) {
        const subLinkIdentity = await resolveInlineChatRepoIdentity(realDir, 'link-nested/file.ts')
        expect(subLinkIdentity.kind).toBe('git')
        if (canonicalIdentity.kind === 'git' && subLinkIdentity.kind === 'git') {
          expect(subLinkIdentity.repoCommonDirKey).toBe(canonicalIdentity.repoCommonDirKey)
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
      const expectedNormalized = await normalizeInlineChatIdentityPath(folderDir)
      const expectedHostRoot = resolveRealPathSync(folderDir) ?? folderDir
      expect(folderIdentity).toEqual({
        kind: 'folder',
        repoCommonDirKey: `folder:${expectedNormalized}`,
        repoRoot: expectedHostRoot,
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
          `git:${await normalizeInlineChatIdentityPath(join(nestedGitDir, '.git'))}`
        )
      }

      const corruptDir = makeTempDir('ic-t1-5-corrupt-')
      writeFileSync(join(corruptDir, '.git'), 'gitdir: ./missing-git-dir\n', 'utf8')
      expect(await resolveInlineChatRepoIdentity(corruptDir)).toEqual({
        kind: 'unavailable',
        reason: 'git-error'
      })

      const corruptFolderGitDir = makeTempDir('ic-t1-5-corrupt-dir-')
      mkdirSync(join(corruptFolderGitDir, '.git'), { recursive: true })
      mkdirSync(join(corruptFolderGitDir, 'src'), { recursive: true })
      expect(await resolveInlineChatRepoIdentity(corruptFolderGitDir, 'src/file.ts')).toEqual({
        kind: 'unavailable',
        reason: 'git-error'
      })
    })

    it('resolves trunk ref priority: worktreeBaseRef -> origin/HEAD -> upstream/HEAD -> main -> master -> null', async () => {
      const repoDir = makeTempDir('ic-t1-5-trunk-')
      const headSha = initRepoWithCommit(repoDir, { branch: 'custom-only' })

      expect(await resolveTrunkRef(repoDir)).toBeNull()

      runGit(['update-ref', 'refs/heads/master', headSha], repoDir)
      expect(await resolveTrunkRef(repoDir)).toBe('refs/heads/master')

      runGit(['update-ref', 'refs/heads/main', headSha], repoDir)
      expect(await resolveTrunkRef(repoDir)).toBe('refs/heads/main')

      runGit(['update-ref', 'refs/remotes/upstream/trunk', headSha], repoDir)
      runGit(['symbolic-ref', 'refs/remotes/upstream/HEAD', 'refs/remotes/upstream/trunk'], repoDir)
      expect(await resolveTrunkRef(repoDir)).toBe('refs/remotes/upstream/trunk')

      runGit(['update-ref', 'refs/remotes/origin/develop', headSha], repoDir)
      runGit(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/develop'], repoDir)
      expect(await resolveTrunkRef(repoDir)).toBe('refs/remotes/origin/develop')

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

      runGit(['tag', 'v1.0.0', headSha], repoDir)
      expect(await resolveTrunkRef(repoDir, { worktreeBaseRef: 'nonexistent-branch' })).toBe(
        'refs/remotes/origin/develop'
      )
      expect(await resolveTrunkRef(repoDir, { worktreeBaseRef: 'refs/tags/v1.0.0' })).toBe(
        'refs/remotes/origin/develop'
      )
    })

    it('caches per workspace and refreshes automatically when .git/config or unborn trunk refs change', async () => {
      const repoDir = makeTempDir('ic-t1-5-cache-')
      runGit(['init'], repoDir)
      runGit(['symbolic-ref', 'HEAD', 'refs/heads/main'], repoDir)
      mkdirSync(join(repoDir, 'src'), { recursive: true })
      mkdirSync(join(repoDir, 'lib'), { recursive: true })
      writeFileSync(join(repoDir, 'src', 'a.ts'), 'export const a = 1\n', 'utf8')
      writeFileSync(join(repoDir, 'lib', 'b.ts'), 'export const b = 2\n', 'utf8')

      let gitCalls = 0
      const resolver = createInlineChatRepoIdentityResolver({
        gitExec: (args, opts) => {
          gitCalls += 1
          return gitExecFileAsync(args, opts)
        }
      })

      // Unborn repo resolves with trunkRef === null.
      const unborn = await resolver.resolve(repoDir, 'src/a.ts')
      expect(unborn.kind).toBe('git')
      if (unborn.kind === 'git') {
        expect(unborn.trunkRef).toBeNull()
      }
      const callsAfterFirst = gitCalls

      // Opening another file in another directory hits cache with 0 extra Git calls.
      const cachedHit = await resolver.resolve(repoDir, 'lib/b.ts')
      expect(cachedHit.kind).toBe('git')
      if (cachedHit.kind === 'git') {
        expect(cachedHit.anchorFilePath).toBe('lib/b.ts')
      }
      expect(gitCalls).toBe(callsAfterFirst)

      // First commit creates refs/heads/main -> cache refreshes trunkRef automatically.
      runGit(['add', '.'], repoDir)
      runGit(['commit', '-m', 'first commit'], repoDir)
      const afterCommit = await resolver.resolve(repoDir, 'src/a.ts')
      expect(afterCommit.kind).toBe('git')
      if (afterCommit.kind === 'git') {
        expect(afterCommit.trunkRef).toBe('refs/heads/main')
      }
      expect(gitCalls).toBeGreaterThan(callsAfterFirst)

      // Adding a remote modifies .git/config -> cache refreshes remoteKeys automatically.
      const callsBeforeRemote = gitCalls
      runGit(['remote', 'add', 'origin', 'https://github.com/org/cached-refresh.git'], repoDir)
      const afterRemote = await resolver.resolve(repoDir, 'src/a.ts')
      expect(afterRemote.kind).toBe('git')
      if (afterRemote.kind === 'git') {
        expect(afterRemote.remoteKeys).toEqual(['git-remote:github.com/org/cached-refresh'])
      }
      expect(gitCalls).toBeGreaterThan(callsBeforeRemote)
    })
  }
)
