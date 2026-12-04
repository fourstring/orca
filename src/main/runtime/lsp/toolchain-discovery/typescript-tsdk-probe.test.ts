import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { VTSLS_SERVER_DESCRIPTOR } from '../../../../shared/lsp/server-descriptors/builtin/vtsls-server-descriptor'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { filterCandidatesForWorkspaceTrust } from '../process-launch/lsp-command-candidate-resolver'
import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'
import { LspSessionSupervisor } from '../session-pool/lsp-session-supervisor'
import { createInMemoryLspHarness } from '../session-pool/lsp-session-test-harness'
import { probeWorkspaceTypeScriptTsdk } from './typescript-tsdk-probe'

const tempRoots: string[] = []

async function createTempDir(prefix: string): Promise<string> {
  const safeTmpBase =
    process.platform === 'win32' && process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Temp')
      : os.tmpdir()
  const dir = await mkdtemp(path.join(safeTmpBase, prefix))
  tempRoots.push(dir)
  return dir
}

async function createFakeTypeScriptInstall(baseDir: string, version: string): Promise<string> {
  const tsDir = path.join(baseDir, 'node_modules', 'typescript')
  const libDir = path.join(tsDir, 'lib')
  await mkdir(libDir, { recursive: true })
  await writeFile(path.join(libDir, 'tsserver.js'), '// stub\n', 'utf8')
  await writeFile(path.join(tsDir, 'package.json'), JSON.stringify({ version }), 'utf8')
  return libDir
}

describe('TypeScript tsdk probe & builtin vtsls session startup', () => {
  afterEach(async () => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()
      if (dir) {
        await rm(dir, { recursive: true, force: true })
      }
    }
  })

  it('registers VTSLS_SERVER_DESCRIPTOR by default and probes projectRoot then workspaceBoundary only when trusted', async () => {
    const registry = new LspDescriptorRegistry()
    expect(registry.getDescriptor('vtsls')).toEqual(VTSLS_SERVER_DESCRIPTOR)
    expect(
      registry
        .resolveDescriptorsForDocument({ languageId: 'typescriptreact', filePath: '/repo/App.tsx' })
        .map((d) => d.id)
    ).toContain('vtsls')

    const repoRoot = await createTempDir('orca-tsdk-repo-')
    const appRoot = path.join(repoRoot, 'packages', 'web')
    await mkdir(appRoot, { recursive: true })
    const rootLibDir = await createFakeTypeScriptInstall(repoRoot, '5.8.2')

    // Untrusted workspace must never probe or return workspace tsdk.
    await expect(
      probeWorkspaceTypeScriptTsdk({
        projectRoot: appRoot,
        workspaceBoundary: repoRoot,
        trustedWorkspace: false
      })
    ).resolves.toBeNull()

    // Trusted monorepo subpackage falls back to workspaceBoundary tsdk.
    const fromBoundary = await probeWorkspaceTypeScriptTsdk({
      projectRoot: appRoot,
      workspaceBoundary: repoRoot,
      trustedWorkspace: true
    })
    expect(fromBoundary).toEqual({
      tsdkPath: rootLibDir,
      version: '5.8.2',
      activeToolchainLabel: 'TypeScript 5.8.2'
    })

    // Package-local node_modules/typescript/lib takes precedence over workspaceBoundary.
    const appLibDir = await createFakeTypeScriptInstall(appRoot, '5.9.0-beta')
    const fromProject = await probeWorkspaceTypeScriptTsdk({
      projectRoot: appRoot,
      workspaceBoundary: repoRoot,
      trustedWorkspace: true
    })
    expect(fromProject).toEqual({
      tsdkPath: appLibDir,
      version: '5.9.0-beta',
      activeToolchainLabel: 'TypeScript 5.9.0-beta'
    })
  })

  it('injects probed tsdk and activeToolchainLabel when trusted and locks down untrusted vtsls sessions', async () => {
    const trustedRepo = await createTempDir('orca-vtsls-trusted-')
    const trustedLibDir = await createFakeTypeScriptInstall(trustedRepo, '5.8.3')
    await writeFile(path.join(trustedRepo, 'tsconfig.json'), '{}', 'utf8')
    await mkdir(path.join(trustedRepo, 'src'), { recursive: true })

    const harness = createInMemoryLspHarness()
    let isTrusted = true
    const supervisor = new LspSessionSupervisor({
      spawner: harness.spawner
    })
    supervisor.setWorkspaceTrustEvaluator(() => ({ trusted: isTrusted }))

    const ensuredTrusted = await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: trustedRepo,
      filePath: path.join(trustedRepo, 'src', 'index.ts'),
      languageId: 'typescript'
    })
    expect(ensuredTrusted.sessions).toHaveLength(1)
    expect(ensuredTrusted.sessions[0].activeToolchainLabel).toBe('TypeScript 5.8.3')

    const trustedServer = harness.instances[0]
    const trustedInit = trustedServer.receivedRequests.find((req) => req.method === 'initialize')
    const trustedInitParams = isPlainObjectRecord(trustedInit?.params) ? trustedInit.params : null
    expect(trustedInitParams?.initializationOptions).toMatchObject({
      vtsls: { tsserver: { globalTsdk: trustedLibDir } },
      typescript: { tsdk: trustedLibDir }
    })

    const trustedConfig = await trustedServer.serverChannel.sendRequest('workspace/configuration', {
      items: [{ section: 'vtsls.tsserver.globalTsdk' }, { section: 'typescript.tsdk' }]
    })
    expect(trustedConfig).toEqual([trustedLibDir, trustedLibDir])

    // Untrusted workspace must never load workspace tsdk or workspace plugins/candidates.
    const untrustedRepo = await createTempDir('orca-vtsls-untrusted-')
    await createFakeTypeScriptInstall(untrustedRepo, '5.8.3')
    await writeFile(path.join(untrustedRepo, 'tsconfig.json'), '{}', 'utf8')
    await mkdir(path.join(untrustedRepo, 'src'), { recursive: true })
    isTrusted = false

    expect(
      filterCandidatesForWorkspaceTrust(VTSLS_SERVER_DESCRIPTOR, false).map((c) => c.command)
    ).not.toContain('node_modules/.bin/vtsls')

    const ensuredUntrusted = await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: untrustedRepo,
      filePath: path.join(untrustedRepo, 'src', 'app.ts'),
      languageId: 'typescript'
    })
    expect(ensuredUntrusted.sessions).toHaveLength(1)
    expect(ensuredUntrusted.sessions[0].trustedWorkspace).toBe(false)
    expect(ensuredUntrusted.sessions[0].activeToolchainLabel).toBeUndefined()

    const untrustedServer = harness.instances[1]
    const untrustedInit = untrustedServer.receivedRequests.find(
      (req) => req.method === 'initialize'
    )
    const untrustedInitParams = isPlainObjectRecord(untrustedInit?.params)
      ? untrustedInit.params
      : null
    expect(untrustedInitParams?.initializationOptions).toMatchObject({
      vtsls: { autoUseWorkspaceTsdk: false, tsserver: { globalTsdk: null, globalPlugins: [] } },
      typescript: { tsdk: null, tsserver: { pluginPaths: [], globalPlugins: [] } }
    })

    const untrustedConfig = await untrustedServer.serverChannel.sendRequest(
      'workspace/configuration',
      {
        items: [
          { section: 'vtsls.autoUseWorkspaceTsdk' },
          { section: 'vtsls.tsserver.globalTsdk' },
          { section: 'typescript.tsdk' },
          { section: 'typescript.tsserver.pluginPaths' }
        ]
      }
    )
    expect(untrustedConfig).toEqual([false, null, null, []])

    await supervisor.dispose()
  })
})
