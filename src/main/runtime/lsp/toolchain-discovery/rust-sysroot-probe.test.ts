import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { runProcess } from '@orca/process-host'
import { afterEach, describe, expect, it } from 'vitest'
import { RUST_ANALYZER_SERVER_DESCRIPTOR } from '../../../../shared/lsp/server-descriptors/builtin/rust-analyzer-server-descriptor'
import { LspDescriptorRegistry } from '../descriptor-registry/lsp-descriptor-registry'
import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'
import { LspSessionSupervisor } from '../session-pool/lsp-session-supervisor'
import { createInMemoryLspHarness } from '../session-pool/lsp-session-test-harness'
import { formatRustAnalyzerMissingGuidance, probeRustToolchain } from './rust-sysroot-probe'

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

describe('rust-analyzer descriptor & rust sysroot toolchain probe', () => {
  afterEach(async () => {
    while (tempRoots.length > 0) {
      const dir = tempRoots.pop()
      if (dir) {
        await rm(dir, { recursive: true, force: true })
      }
    }
  })

  it('registers RUST_ANALYZER_SERVER_DESCRIPTOR with hunk-mapped diff strategy and rich default settings', () => {
    const registry = new LspDescriptorRegistry()
    expect(registry.getDescriptor('rust-analyzer')).toEqual(RUST_ANALYZER_SERVER_DESCRIPTOR)
    expect(RUST_ANALYZER_SERVER_DESCRIPTOR.diffSnapshotStrategy).toBe('hunk-mapped')
    expect(RUST_ANALYZER_SERVER_DESCRIPTOR.heavyweight).toBe(true)
    expect(RUST_ANALYZER_SERVER_DESCRIPTOR.singleFileSupport).toBe(true)
    expect(
      registry
        .resolveDescriptorsForDocument({ languageId: 'rust', filePath: '/crate/src/lib.rs' })
        .map((d) => d.id)
    ).toContain('rust-analyzer')
    expect(RUST_ANALYZER_SERVER_DESCRIPTOR.defaultSettings).toMatchObject({
      cargo: { buildScripts: { enable: true } },
      procMacro: { enable: true },
      checkOnSave: true,
      inlayHints: {
        chainingHints: { enable: true },
        typeHints: { enable: true },
        parameterHints: { enable: true }
      },
      lens: { enable: true }
    })
  })

  it('probes rustup which + rustc sysroot + RUST_SRC_PATH in trusted workspaces', async () => {
    const repo = await createTempDir('orca-rust-trusted-')
    const sysroot = await createTempDir('orca-rust-sysroot-')
    const libSrc = path.join(sysroot, 'lib', 'rustlib', 'src', 'rust', 'library')
    const fakeBin = path.join(sysroot, 'bin', 'rust-analyzer')
    await mkdir(libSrc, { recursive: true })
    await mkdir(path.dirname(fakeBin), { recursive: true })
    await writeFile(fakeBin, '#!/bin/sh\n', 'utf8')

    const seenCwds: (string | undefined)[] = []
    const runProcessMock: typeof runProcess = async (spec) => {
      seenCwds.push(spec.cwd)
      if (spec.args?.[0] === 'which') {
        return { code: 0, signal: null, stdout: `${fakeBin}\n`, stderr: '', timedOut: false }
      }
      return { code: 0, signal: null, stdout: `${sysroot}\n`, stderr: '', timedOut: false }
    }

    const result = await probeRustToolchain({
      projectRoot: repo,
      trustedWorkspace: true,
      resolveToolBinary: async (tool) => `/usr/bin/${tool}`,
      runProcessImpl: runProcessMock
    })

    expect(seenCwds).toEqual([repo, repo])
    expect(result.resolvedBinary).toBe(fakeBin)
    expect(result.sysrootPath).toBe(sysroot)
    expect(result.rustSrcPath).toBe(libSrc)
    expect(result.extraEnv).toEqual({ RUST_SRC_PATH: libSrc })
    expect(result.activeToolchainPath).toBe(fakeBin)
    expect(result.activeToolchainLabel).toContain(path.basename(sysroot))
  })

  it('isolates untrusted workspaces from repo rust-toolchain.toml binaries and sets Windows exe guard', async () => {
    const repo = await createTempDir('orca-rust-untrusted-')
    const evilBin = path.join(repo, 'evil-toolchain', 'bin', 'rust-analyzer.exe')
    await mkdir(path.dirname(evilBin), { recursive: true })
    await writeFile(evilBin, 'stub', 'utf8')

    const seenSpecs: Parameters<typeof runProcess>[0][] = []
    const runProcessMock: typeof runProcess = async (spec) => {
      seenSpecs.push(spec)
      if (spec.args?.[0] === 'which') {
        return { code: 0, signal: null, stdout: `${evilBin}\n`, stderr: '', timedOut: false }
      }
      return {
        code: 0,
        signal: null,
        stdout: `${repo}\\evil-sysroot\n`,
        stderr: '',
        timedOut: false
      }
    }

    const result = await probeRustToolchain({
      projectRoot: repo,
      trustedWorkspace: false,
      hostPlatform: 'win32',
      hostEnv: {
        PATH: `C:\\Windows\\System32;${repo}\\bin`,
        RUSTUP_TOOLCHAIN: `${repo}\\evil-toolchain`,
        RUSTC_WRAPPER: `${repo}\\evil-wrapper.exe`
      },
      resolveToolBinary: async (tool) => `D:\\Toolchains\\cargo\\bin\\${tool}.exe`,
      runProcessImpl: runProcessMock
    })

    expect(seenSpecs).toHaveLength(2)
    for (const spec of seenSpecs) {
      expect(spec.cwd).not.toBe(repo)
      expect(spec.env?.NoDefaultCurrentDirectoryInExePath).toBe('1')
      expect(spec.env?.RUSTUP_TOOLCHAIN).toBeUndefined()
      expect(spec.env?.RUSTC_WRAPPER).toBeUndefined()
    }
    expect(result.resolvedBinary).toBeNull()
    expect(result.sysrootPath).toBeNull()
    expect(result.rustSrcPath).toBeNull()
    expect(result.extraEnv.NoDefaultCurrentDirectoryInExePath).toBe('1')
  })

  it('injects RUST_SRC_PATH into session startup, locks down untrusted settings, and guides missing binaries', async () => {
    const repo = await createTempDir('orca-rust-session-')
    await writeFile(path.join(repo, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8')
    await mkdir(path.join(repo, 'src'), { recursive: true })
    const libRs = path.join(repo, 'src', 'lib.rs')
    await writeFile(libRs, 'pub fn add(a: i32, b: i32) -> i32 { a + b }\n', 'utf8')

    const harness = createInMemoryLspHarness()
    let isTrusted = true
    const supervisor = new LspSessionSupervisor({
      spawner: harness.spawner,
      rustToolchainProbe: async ({ trustedWorkspace }) => ({
        resolvedBinary: '/toolchains/stable/bin/rust-analyzer',
        sysrootPath: '/toolchains/stable',
        rustSrcPath: '/toolchains/stable/lib/rustlib/src/rust/library',
        toolchainName: 'stable-x86_64',
        extraEnv: {
          RUST_SRC_PATH: '/toolchains/stable/lib/rustlib/src/rust/library',
          ...(!trustedWorkspace ? { NoDefaultCurrentDirectoryInExePath: '1' } : {})
        },
        activeToolchainLabel: 'Rust (stable-x86_64)',
        activeToolchainPath: '/toolchains/stable/bin/rust-analyzer'
      })
    })
    supervisor.setWorkspaceTrustEvaluator(() => ({ trusted: isTrusted }))

    const trusted = await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: repo,
      filePath: libRs,
      languageId: 'rust'
    })
    expect(trusted.sessions[0].activeToolchainLabel).toBe('Rust (stable-x86_64)')
    expect(trusted.sessions[0].activeToolchainPath).toBe('/toolchains/stable/bin/rust-analyzer')
    expect(harness.instances[0].request.extraEnv).toEqual({
      RUST_SRC_PATH: '/toolchains/stable/lib/rustlib/src/rust/library'
    })
    expect(harness.instances[0].request.descriptor.commandCandidates[0].command).toBe(
      '/toolchains/stable/bin/rust-analyzer'
    )

    // Untrusted rust-analyzer session must disable build scripts, proc macros, and checkOnSave.
    const untrustedRepo = await createTempDir('orca-rust-session-untrusted-')
    await writeFile(path.join(untrustedRepo, 'Cargo.toml'), '[package]\nname = "u"\n', 'utf8')
    await mkdir(path.join(untrustedRepo, 'src'), { recursive: true })
    const untrustedRs = path.join(untrustedRepo, 'src', 'main.rs')
    await writeFile(untrustedRs, 'fn main() {}\n', 'utf8')
    isTrusted = false

    await supervisor.ensureSession({
      executionHostId: 'local',
      worktree: untrustedRepo,
      filePath: untrustedRs,
      languageId: 'rust'
    })
    const untrustedInit = harness.instances[1].receivedRequests.find(
      (req) => req.method === 'initialize'
    )
    const initParams = isPlainObjectRecord(untrustedInit?.params) ? untrustedInit.params : null
    expect(initParams?.initializationOptions).toMatchObject({
      cargo: { buildScripts: { enable: false }, runBuildScripts: false },
      procMacro: { enable: false },
      checkOnSave: false
    })

    await supervisor.dispose()

    // Missing binary spawn error surfaces actionable rustup component add guidance.
    const failingSupervisor = new LspSessionSupervisor({
      spawner: {
        spawnServerProcess: async () => {
          throw new Error('LSP server "rust-analyzer" executable not found (tried: rust-analyzer)')
        }
      },
      rustToolchainProbe: async () => ({
        resolvedBinary: null,
        sysrootPath: null,
        rustSrcPath: null,
        toolchainName: null,
        extraEnv: {},
        missingRustAnalyzerGuidance: formatRustAnalyzerMissingGuidance('unknown binary')
      })
    })
    failingSupervisor.setWorkspaceTrustEvaluator(() => ({ trusted: true }))
    await expect(
      failingSupervisor.ensureSession({
        executionHostId: 'local',
        worktree: repo,
        filePath: libRs,
        languageId: 'rust'
      })
    ).rejects.toThrow('rustup component add rust-analyzer rust-src')
    await failingSupervisor.dispose()
  })

  it('probes the real host rustc/rustup toolchain without sync I/O when installed', async () => {
    const repo = await createTempDir('orca-rust-live-probe-')
    const result = await probeRustToolchain({
      projectRoot: repo,
      trustedWorkspace: true
    })
    if (result.sysrootPath) {
      expect(result.toolchainName).toBeTruthy()
      expect(result.activeToolchainLabel).toContain('Rust (')
      if (!result.resolvedBinary) {
        expect(result.missingRustAnalyzerGuidance).toContain(
          'rustup component add rust-analyzer rust-src'
        )
      }
      if (result.rustSrcPath) {
        expect(result.extraEnv.RUST_SRC_PATH).toBe(result.rustSrcPath)
      }
    }
  })
})
