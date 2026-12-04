import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { CLANGD_SERVER_DESCRIPTOR } from '../../../../shared/lsp/server-descriptors/builtin/clangd-server-descriptor'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { sanitizeCandidateArgs } from '../process-launch/lsp-command-candidate-resolver'
import { createWslLspUriTranslator } from '../process-launch/wsl-lsp-uri-translator'
import { LspSessionSupervisor } from '../session-pool/lsp-session-supervisor'
import { createInMemoryLspHarness } from '../session-pool/lsp-session-test-harness'
import { locateClangdCompileCommands } from './clangd-compile-commands-locator'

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

async function writeCompileCommands(dir: string): Promise<string> {
  await mkdir(dir, { recursive: true })
  const filePath = path.join(dir, 'compile_commands.json')
  await writeFile(filePath, '[]\n', 'utf8')
  return filePath
}

describe('clangd descriptor & compile_commands.json locator', () => {
  afterEach(async () => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()
      if (dir) {
        await rm(dir, { recursive: true, force: true })
      }
    }
  })

  it('registers CLANGD_SERVER_DESCRIPTOR for C/C++/CUDA/ObjC and strips --query-driver when untrusted', () => {
    const registry = new LspDescriptorRegistry()
    expect(registry.getDescriptor('clangd')).toEqual(CLANGD_SERVER_DESCRIPTOR)
    expect(CLANGD_SERVER_DESCRIPTOR.diffSnapshotStrategy).toBe('shadow-sibling')
    expect(CLANGD_SERVER_DESCRIPTOR.heavyweight).toBe(true)
    expect(CLANGD_SERVER_DESCRIPTOR.singleFileSupport).toBe(true)

    for (const [languageId, filePath] of [
      ['c', '/repo/main.c'],
      ['cpp', '/repo/engine.cpp'],
      ['cuda-cpp', '/repo/kernel.cu'],
      ['cuda', '/repo/kernel.cu'],
      ['objective-c', '/repo/app.m'],
      ['objective-cpp', '/repo/bridge.mm']
    ]) {
      expect(
        registry.resolveDescriptorsForDocument({ languageId, filePath }).map((d) => d.id)
      ).toContain('clangd')
    }

    const candidate = CLANGD_SERVER_DESCRIPTOR.commandCandidates[0]
    const trustedArgs = sanitizeCandidateArgs(candidate, CLANGD_SERVER_DESCRIPTOR, {
      trustedWorkspace: true
    })
    expect(trustedArgs).toContain('--offset-encoding=utf-16')
    expect(trustedArgs).toContain('--query-driver=**')

    const untrustedArgs = sanitizeCandidateArgs(candidate, CLANGD_SERVER_DESCRIPTOR, {
      trustedWorkspace: false
    })
    expect(untrustedArgs).toContain('--offset-encoding=utf-16')
    expect(untrustedArgs.some((arg) => arg.includes('query-driver'))).toBe(false)
  })

  it('probes compile_commands.json in priority order including cmake-build-* directories', async () => {
    const repo = await createTempDir('orca-clangd-probe-')

    await expect(locateClangdCompileCommands({ projectRoot: repo })).resolves.toBeNull()

    const cmakeDir = path.join(repo, 'cmake-build-debug')
    const cmakeFile = await writeCompileCommands(cmakeDir)
    const fromCmake = await locateClangdCompileCommands({ projectRoot: repo })
    expect(fromCmake).toEqual({
      compileCommandsFile: cmakeFile,
      compileCommandsDir: cmakeDir,
      wireCompileCommandsDir: cmakeDir,
      cliArg: `--compile-commands-dir=${cmakeDir}`,
      activeToolchainLabel: 'compile_commands.json (cmake-build-debug)',
      activeToolchainPath: cmakeFile
    })

    const outReleaseDir = path.join(repo, 'out', 'Release')
    await writeCompileCommands(outReleaseDir)
    expect((await locateClangdCompileCommands({ projectRoot: repo }))?.compileCommandsDir).toBe(
      outReleaseDir
    )

    const outDebugDir = path.join(repo, 'out', 'Debug')
    await writeCompileCommands(outDebugDir)
    expect((await locateClangdCompileCommands({ projectRoot: repo }))?.compileCommandsDir).toBe(
      outDebugDir
    )

    const buildDir = path.join(repo, 'build')
    const buildFile = await writeCompileCommands(buildDir)
    expect(await locateClangdCompileCommands({ projectRoot: repo })).toMatchObject({
      compileCommandsDir: buildDir,
      compileCommandsFile: buildFile,
      activeToolchainLabel: 'compile_commands.json (build)'
    })

    const rootFile = await writeCompileCommands(repo)
    expect(await locateClangdCompileCommands({ projectRoot: repo })).toMatchObject({
      compileCommandsDir: repo,
      compileCommandsFile: rootFile,
      activeToolchainLabel: 'compile_commands.json'
    })
  })

  it('translates --compile-commands-dir and bare switchSourceHeader URIs for WSL guests', async () => {
    const wslRoot = '\\\\wsl.localhost\\Ubuntu\\home\\dev\\tensor'
    const wslBuildFile = `${wslRoot}\\build\\compile_commands.json`
    const located = await locateClangdCompileCommands({
      projectRoot: wslRoot,
      executionHostId: 'local',
      hostPlatform: 'win32',
      probeFs: {
        isFile: async (filePath) => filePath === wslBuildFile,
        listSubdirectories: async () => ['build']
      }
    })
    expect(located).toEqual({
      compileCommandsFile: wslBuildFile,
      compileCommandsDir: `${wslRoot}\\build`,
      wireCompileCommandsDir: '/home/dev/tensor/build',
      cliArg: '--compile-commands-dir=/home/dev/tensor/build',
      activeToolchainLabel: 'compile_commands.json (build)',
      activeToolchainPath: wslBuildFile
    })

    const translator = createWslLspUriTranslator({
      distro: 'Ubuntu',
      authority: 'wsl.localhost',
      hostWorkspaceRoot: wslRoot
    })
    const hostHeaderUri = translator.rewriteGuestToHostPayload(
      'file:///home/dev/tensor/include/kernel.cuh'
    )
    expect(hostHeaderUri).toBe('file://wsl.localhost/Ubuntu/home/dev/tensor/include/kernel.cuh')
  })

  it('wires --compile-commands-dir and activeToolchain fields into clangd session startup', async () => {
    const repo = await createTempDir('orca-clangd-session-')
    const buildDir = path.join(repo, 'build')
    const compileCommandsFile = await writeCompileCommands(buildDir)
    await mkdir(path.join(repo, 'src'), { recursive: true })
    const cppFile = path.join(repo, 'src', 'shader.cpp')
    await writeFile(cppFile, 'int main() { return 0; }\n', 'utf8')

    const harness = createInMemoryLspHarness()
    harness.setRequestHandler((_inst, method) => {
      if (method === 'textDocument/switchSourceHeader') {
        return `file:///${path.join(repo, 'src', 'shader.hpp').replace(/\\/g, '/')}`
      }
      return null
    })

    const supervisor = new LspSessionSupervisor({ spawner: harness.spawner })
    supervisor.setWorkspaceTrustEvaluator(() => ({ trusted: true }))

    const ensured = await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: repo,
      filePath: cppFile,
      languageId: 'cpp'
    })
    expect(ensured.sessions).toHaveLength(1)
    expect(ensured.sessions[0].serverId).toBe('clangd')
    expect(ensured.sessions[0].activeToolchainLabel).toBe('compile_commands.json (build)')
    expect(ensured.sessions[0].activeToolchainPath).toBe(compileCommandsFile)
    expect(harness.instances[0].request.extraArgs).toEqual([`--compile-commands-dir=${buildDir}`])

    const switched = await supervisor.request({
      executionHostId: 'local',
      worktree: repo,
      filePath: cppFile,
      languageId: 'cpp',
      serverId: 'clangd',
      method: 'textDocument/switchSourceHeader',
      lspParams: { uri: `file:///${cppFile.replace(/\\/g, '/')}` }
    })
    expect(switched.responses[0]?.result).toContain('shader.hpp')

    await supervisor.dispose()
  })
})
