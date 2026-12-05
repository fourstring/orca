import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { LspCommandCandidate } from '../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import {
  comparablePathKey,
  isWindowsStylePath,
  normalizeHostFilesystemPath
} from '../descriptor-registry/lsp-project-root-resolver'
import { isPlainObjectRecord } from '../process-launch/lsp-file-uri-codec'

export type TypeScriptTsdkProbeFs = {
  isFile(filePath: string): Promise<boolean>
  readFile(filePath: string): Promise<string>
}

export type TypeScriptTsdkProbeResult = {
  tsdkPath: string
  version: string | null
  activeToolchainLabel: string
}

export type TypeScriptNativeLspProbeResult = {
  kind: 'ts-native-lsp'
  tscEntryPath: string
  binTscPath: string
  version: string
  activeToolchainLabel: string
}

export type TypeScriptToolchainProbeResult =
  | (TypeScriptTsdkProbeResult & { kind: 'vtsls-tsdk' })
  | TypeScriptNativeLspProbeResult

const defaultTsdkProbeFs: TypeScriptTsdkProbeFs = {
  async isFile(filePath: string): Promise<boolean> {
    try {
      return (await stat(filePath)).isFile()
    } catch {
      return false
    }
  },
  readFile(filePath: string): Promise<string> {
    return readFile(filePath, 'utf8')
  }
}

async function readTypeScriptPackageVersion(
  tsPackageDir: string,
  pathApi: typeof path.posix | typeof path.win32,
  probeFs: TypeScriptTsdkProbeFs
): Promise<string | null> {
  try {
    const raw = await probeFs.readFile(pathApi.join(tsPackageDir, 'package.json'))
    const parsed: unknown = JSON.parse(raw)
    if (isPlainObjectRecord(parsed) && typeof parsed.version === 'string') {
      const trimmed = parsed.version.trim()
      return trimmed.length > 0 ? trimmed : null
    }
  } catch {
    return null
  }
  return null
}

function collectProbeCandidateRoots(
  projectRoot: string,
  workspaceBoundary?: string | null
): string[] {
  const roots: string[] = []
  const seen = new Set<string>()
  for (const rawRoot of [projectRoot, workspaceBoundary]) {
    const trimmed = rawRoot?.trim()
    if (!trimmed) {
      continue
    }
    const normalized = normalizeHostFilesystemPath(trimmed)
    const key = comparablePathKey(normalized)
    if (seen.has(key)) {
      continue
    }
    seen.add(key)
    roots.push(normalized)
  }
  return roots
}

function parseTypeScriptMajorVersion(version: string | null): number | null {
  if (!version) {
    return null
  }
  const match = /^(\d+)\./.exec(version.trim())
  if (!match) {
    return null
  }
  const major = Number.parseInt(match[1], 10)
  return Number.isInteger(major) ? major : null
}

function toLaunchRelativePath(
  projectRoot: string,
  targetPath: string,
  pathApi: typeof path.posix | typeof path.win32
): string {
  const rel = pathApi.relative(projectRoot, targetPath)
  if (!rel || pathApi.isAbsolute(rel)) {
    return targetPath
  }
  return rel.replace(/\\/g, '/')
}

export function buildTypeScriptNativeLspCandidates(params: {
  projectRoot: string
  tscEntryPath: string
  binTscPath: string
}): LspCommandCandidate[] {
  const normalizedRoot = normalizeHostFilesystemPath(params.projectRoot)
  const pathApi = isWindowsStylePath(normalizedRoot) ? path.win32 : path.posix
  const tscEntryArg = toLaunchRelativePath(normalizedRoot, params.tscEntryPath, pathApi)
  const binTscCommand = toLaunchRelativePath(normalizedRoot, params.binTscPath, pathApi)
  return [
    {
      command: 'node',
      args: [tscEntryArg, '--lsp', '--stdio'],
      source: 'workspace',
      requiresWorkspaceTrust: true
    },
    {
      command: binTscCommand,
      args: ['--lsp', '--stdio'],
      source: 'workspace',
      requiresWorkspaceTrust: true
    }
  ]
}

export async function probeWorkspaceTypeScriptToolchain(params: {
  projectRoot: string
  workspaceBoundary?: string | null
  trustedWorkspace: boolean
  probeFs?: TypeScriptTsdkProbeFs
}): Promise<TypeScriptToolchainProbeResult | null> {
  // Never probe or load workspace node_modules/typescript in untrusted workspaces.
  if (!params.trustedWorkspace) {
    return null
  }
  const probeFs = params.probeFs ?? defaultTsdkProbeFs
  const roots = collectProbeCandidateRoots(params.projectRoot, params.workspaceBoundary)
  const checks = await Promise.all(
    roots.map(async (root) => {
      const pathApi = isWindowsStylePath(root) ? path.win32 : path.posix
      const tsPackageDir = pathApi.join(root, 'node_modules', 'typescript')
      const libDir = pathApi.join(tsPackageDir, 'lib')
      const tscEntryPath = pathApi.join(libDir, 'tsc.js')
      const [hasTsServer, hasTypeScript, hasTscJs] = await Promise.all([
        probeFs.isFile(pathApi.join(libDir, 'tsserver.js')),
        probeFs.isFile(pathApi.join(libDir, 'typescript.js')),
        probeFs.isFile(tscEntryPath)
      ])
      if (!hasTsServer && !hasTypeScript && !hasTscJs) {
        return null
      }
      const version = await readTypeScriptPackageVersion(tsPackageDir, pathApi, probeFs)
      if (hasTsServer || hasTypeScript) {
        return {
          kind: 'vtsls-tsdk' as const,
          tsdkPath: libDir,
          version,
          activeToolchainLabel: version ? `TypeScript ${version}` : `TypeScript ${libDir}`
        }
      }
      const major = parseTypeScriptMajorVersion(version)
      if (major !== null && major >= 7 && version) {
        return {
          kind: 'ts-native-lsp' as const,
          tscEntryPath,
          binTscPath: pathApi.join(root, 'node_modules', '.bin', 'tsc'),
          version,
          activeToolchainLabel: `TypeScript ${version} (native)`
        }
      }
      return null
    })
  )
  return checks.find((entry) => entry !== null) ?? null
}

export async function probeWorkspaceTypeScriptTsdk(params: {
  projectRoot: string
  workspaceBoundary?: string | null
  trustedWorkspace: boolean
  probeFs?: TypeScriptTsdkProbeFs
}): Promise<TypeScriptTsdkProbeResult | null> {
  const probed = await probeWorkspaceTypeScriptToolchain(params)
  if (!probed || probed.kind !== 'vtsls-tsdk') {
    return null
  }
  return {
    tsdkPath: probed.tsdkPath,
    version: probed.version,
    activeToolchainLabel: probed.activeToolchainLabel
  }
}

export function applyVtslsTsdkToConfig(
  base: Readonly<Record<string, unknown>> | undefined,
  tsdkPath: string
): Record<string, unknown> {
  const root = isPlainObjectRecord(base) ? { ...base } : {}
  const prevVtsls = isPlainObjectRecord(root.vtsls) ? root.vtsls : {}
  const prevTsserver = isPlainObjectRecord(prevVtsls.tsserver) ? prevVtsls.tsserver : {}
  const prevTypeScript = isPlainObjectRecord(root.typescript) ? root.typescript : {}
  return {
    ...root,
    vtsls: {
      ...prevVtsls,
      tsserver: {
        ...prevTsserver,
        globalTsdk: tsdkPath
      }
    },
    typescript: {
      ...prevTypeScript,
      tsdk: tsdkPath
    }
  }
}
