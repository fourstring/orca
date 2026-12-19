import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { BASEDPYRIGHT_SERVER_DESCRIPTOR } from '../../../../shared/lsp/server-descriptors/builtin/basedpyright-server-descriptor'
import { RUFF_SERVER_DESCRIPTOR } from '../../../../shared/lsp/server-descriptors/builtin/ruff-server-descriptor'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { filterCandidatesForWorkspaceTrust } from '../process-launch/lsp-command-candidate-resolver'
import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'
import { LspHostProcessSpawner } from '../process-launch/lsp-host-process-spawner'
import { LspSessionSupervisor } from '../session-pool/lsp-session-supervisor'
import { createInMemoryLspHarness } from '../session-pool/lsp-session-test-harness'
import { probePythonInterpreter, type PythonInterpreterProbeFs } from './python-interpreter-probe'

const tempRoots: string[] = []

function makeVirtualFs(files: Record<string, string | true>): PythonInterpreterProbeFs {
  const norm = (p: string): string => p.replace(/\\/g, '/').toLowerCase()
  const entries = new Map(Object.entries(files).map(([k, v]) => [norm(k), v]))
  return {
    isExecutable: async (p) => entries.has(norm(p)),
    isFile: async (p) => entries.has(norm(p)),
    readFile: async (p) => {
      const val = entries.get(norm(p))
      if (typeof val === 'string') {
        return val
      }
      throw new Error(`ENOENT: ${p}`)
    }
  }
}

async function createTempDir(prefix: string): Promise<string> {
  const base =
    process.platform === 'win32' && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Temp')
      : os.tmpdir()
  const dir = await mkdtemp(path.join(base, prefix))
  tempRoots.push(dir)
  return dir
}

describe('Python basedpyright + ruff descriptors & async interpreter probe', () => {
  afterEach(async () => {
    for (const dir of tempRoots.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('registers basedpyright primary + ruff companion builtins and blocks workspace candidates when untrusted', () => {
    const registry = new LspDescriptorRegistry()
    expect(registry.getDescriptor('basedpyright')).toEqual(BASEDPYRIGHT_SERVER_DESCRIPTOR)
    expect(registry.getDescriptor('ruff')).toEqual(RUFF_SERVER_DESCRIPTOR)
    expect(
      registry
        .resolveDescriptorsForDocument({ languageId: 'python', filePath: '/repo/app/main.py' })
        .map((d) => d.id)
    ).toEqual(['basedpyright', 'ruff'])

    const bpCmds = filterCandidatesForWorkspaceTrust(BASEDPYRIGHT_SERVER_DESCRIPTOR, false).map(
      (c) => c.command
    )
    expect(bpCmds).toContain('basedpyright-langserver')
    expect(bpCmds.some((cmd) => cmd.startsWith('.venv/'))).toBe(false)

    const ruffCmds = filterCandidatesForWorkspaceTrust(RUFF_SERVER_DESCRIPTOR, false).map(
      (c) => c.command
    )
    expect(ruffCmds).toContain('ruff')
    expect(ruffCmds.some((cmd) => cmd.startsWith('.venv/'))).toBe(false)
  })

  it('discovers Windows & POSIX .venv when trusted and falls back to system Python when untrusted', async () => {
    const winBase = {
      projectRoot: 'C:\\repo',
      platform: 'win32' as const,
      env: { PATH: 'C:\\repo\\.venv\\Scripts;C:\\Python312' },
      probeFs: makeVirtualFs({
        'C:/repo/.venv/Scripts/python.exe': true,
        'C:/Python312/python.exe': true
      })
    }
    await expect(probePythonInterpreter({ ...winBase, trustedWorkspace: true })).resolves.toEqual({
      pythonPath: 'C:\\repo\\.venv\\Scripts\\python.exe',
      source: 'workspace-venv',
      activeToolchainLabel: 'Python (.venv)'
    })
    // Untrusted workspace must ignore workspace .venv and workspace PATH entries.
    await expect(probePythonInterpreter({ ...winBase, trustedWorkspace: false })).resolves.toEqual({
      pythonPath: 'C:\\Python312\\python.exe',
      source: 'system',
      activeToolchainLabel: 'Python (system)'
    })
    await expect(
      probePythonInterpreter({
        projectRoot: '/repo',
        trustedWorkspace: true,
        platform: 'linux',
        env: { PATH: '/usr/bin' },
        probeFs: makeVirtualFs({ '/repo/.venv/bin/python': true, '/usr/bin/python3': true })
      })
    ).resolves.toMatchObject({ pythonPath: '/repo/.venv/bin/python', source: 'workspace-venv' })
  })

  it('resolves .pixi, VIRTUAL_ENV, Poetry, CONDA_PREFIX, and pyenv with safe .python-version parsing', async () => {
    const runProbe = (
      files: Record<string, string | true>,
      overrides: Partial<Parameters<typeof probePythonInterpreter>[0]> = {}
    ) =>
      probePythonInterpreter({
        projectRoot: '/repo',
        trustedWorkspace: false,
        platform: 'linux',
        env: {},
        probeFs: makeVirtualFs(files),
        ...overrides
      })

    await expect(
      runProbe({ '/repo/.pixi/envs/default/bin/python': true }, { trustedWorkspace: true })
    ).resolves.toMatchObject({ pythonPath: '/repo/.pixi/envs/default/bin/python', source: 'pixi' })
    await expect(
      runProbe(
        { '/opt/venvs/uv-env/bin/python': true },
        { env: { VIRTUAL_ENV: '/opt/venvs/uv-env' } }
      )
    ).resolves.toMatchObject({
      pythonPath: '/opt/venvs/uv-env/bin/python',
      source: 'virtual-env',
      activeToolchainLabel: 'Python (uv-env)'
    })

    const poetryRun = vi.fn(async () => ({
      code: 0,
      signal: null,
      stdout: '/cache/pypoetry/virtualenvs/app/bin/python\n',
      stderr: '',
      timedOut: false
    }))
    await expect(
      runProbe(
        { '/repo/poetry.lock': 'lock', '/cache/pypoetry/virtualenvs/app/bin/python': true },
        { trustedWorkspace: true, runProcessImpl: poetryRun }
      )
    ).resolves.toMatchObject({
      pythonPath: '/cache/pypoetry/virtualenvs/app/bin/python',
      source: 'poetry',
      activeToolchainLabel: 'Python (poetry)'
    })
    expect(poetryRun).toHaveBeenCalledWith(
      expect.objectContaining({
        program: 'poetry',
        args: ['env', 'info', '--executable'],
        env: expect.objectContaining({ NoDefaultCurrentDirectoryInExePath: '1' })
      })
    )

    await expect(
      runProbe(
        { '/opt/conda/envs/ml/bin/python': true },
        { env: { CONDA_PREFIX: '/opt/conda/envs/ml', CONDA_DEFAULT_ENV: 'ml' } }
      )
    ).resolves.toMatchObject({
      pythonPath: '/opt/conda/envs/ml/bin/python',
      source: 'conda',
      activeToolchainLabel: 'Python (conda: ml)'
    })
    await expect(
      runProbe(
        {
          '/repo/.python-version': '# pin\n3.12.7\n',
          '/home/dev/.pyenv/versions/3.12.7/bin/python': true
        },
        { homeDir: '/home/dev' }
      )
    ).resolves.toMatchObject({
      pythonPath: '/home/dev/.pyenv/versions/3.12.7/bin/python',
      source: 'pyenv',
      activeToolchainLabel: 'Python (pyenv 3.12.7)'
    })
    // Unsafe shell chars or traversal in .python-version fall back to shims.
    await expect(
      runProbe(
        { '/repo/.python-version': '../../etc/$(evil)\n', '/home/dev/.pyenv/shims/python3': true },
        { homeDir: '/home/dev' }
      )
    ).resolves.toMatchObject({
      pythonPath: '/home/dev/.pyenv/shims/python3',
      source: 'pyenv',
      activeToolchainLabel: 'Python (pyenv)'
    })
  })

  it('injects python.pythonPath, basedpyright.analysis, WSL guest translation, and status toolchain metadata', async () => {
    const wslRoot = '\\\\wsl.localhost\\Ubuntu\\home\\dev\\pyapp'
    const wslVenvPy = `${wslRoot}\\.venv\\bin\\python`
    const harness = createInMemoryLspHarness({ useWslTranslatorForDistro: 'Ubuntu' })
    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([BASEDPYRIGHT_SERVER_DESCRIPTOR]),
      spawner: harness.spawner,
      probeFs: { exists: async () => false, readDirNames: async () => [] },
      pythonProbeDeps: {
        platform: 'win32',
        env: {},
        probeFs: makeVirtualFs({ [wslVenvPy]: true })
      }
    })
    supervisor.setWorkspaceTrustEvaluator(() => ({ trusted: true }))

    const ensured = await supervisor.ensureSession({
      executionHostId: 'wsl:Ubuntu',
      worktree: wslRoot,
      filePath: `${wslRoot}\\main.py`,
      languageId: 'python'
    })
    expect(ensured.sessions[0]).toMatchObject({
      serverId: 'basedpyright',
      activeToolchainLabel: 'Python (.venv)',
      activeToolchainPath: wslVenvPy
    })

    const bpServer = harness.instances[0]
    const initParams = bpServer.receivedRequests.find((r) => r.method === 'initialize')?.params
    const initOpts = isPlainObjectRecord(initParams) ? initParams.initializationOptions : null
    expect(initOpts).toMatchObject({
      python: { pythonPath: '/home/dev/pyapp/.venv/bin/python' },
      basedpyright: {
        analysis: {
          typeCheckingMode: 'standard',
          autoImportCompletions: true,
          inlayHints: { variableTypes: true, callArgumentNames: true, functionReturnTypes: true }
        }
      }
    })
    expect(
      await bpServer.serverChannel.sendRequest('workspace/configuration', {
        items: [
          { section: 'python.pythonPath' },
          { section: 'basedpyright.analysis.typeCheckingMode' }
        ]
      })
    ).toEqual(['/home/dev/pyapp/.venv/bin/python', 'standard'])
    await supervisor.dispose()
  })

  it('runs a real stdio ruff server session when ruff.exe is present on host', async () => {
    const ruffExe = 'C:\\ProgramData\\anaconda3\\Scripts\\ruff.exe'
    const hasRuff =
      process.platform === 'win32' &&
      (await stat(ruffExe).then(
        (s) => s.isFile(),
        () => false
      ))
    if (!hasRuff) {
      return
    }
    const repoDir = await createTempDir('orca-live-ruff-')
    const pyFile = path.join(repoDir, 'sample.py')
    const text = 'import os\n\nx = 1\n'
    await writeFile(path.join(repoDir, 'pyproject.toml'), '[tool.ruff]\nline-length = 100\n')
    await writeFile(pyFile, text)

    const supervisor = new LspSessionSupervisor({
      registry: new LspDescriptorRegistry([
        { ...RUFF_SERVER_DESCRIPTOR, commandCandidates: [{ command: ruffExe, args: ['server'] }] }
      ]),
      spawner: new LspHostProcessSpawner()
    })
    supervisor.setWorkspaceTrustEvaluator(() => ({ trusted: true }))

    const diagPromise = new Promise<string[]>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('ruff timeout')), 8000)
      supervisor.subscribeEvents((ev) => {
        if (ev.type === 'diagnostics' && ev.serverId === 'ruff' && ev.diagnostics.length > 0) {
          clearTimeout(timer)
          resolve(ev.diagnostics.map((d) => String(d.code ?? '')))
        }
      })
    })
    await supervisor.syncDocument({
      executionHostId: 'local',
      worktree: repoDir,
      filePath: pyFile,
      documentUri: `file:///${pyFile.replace(/\\/g, '/')}`,
      languageId: 'python',
      syncKind: 'open',
      version: 1,
      text
    })
    expect(await diagPromise).toContain('F401')
    await supervisor.dispose()
  })
})
