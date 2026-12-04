import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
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

export async function probeWorkspaceTypeScriptTsdk(params: {
  projectRoot: string
  workspaceBoundary?: string | null
  trustedWorkspace: boolean
  probeFs?: TypeScriptTsdkProbeFs
}): Promise<TypeScriptTsdkProbeResult | null> {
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
      const [hasTsServer, hasTypeScript] = await Promise.all([
        probeFs.isFile(pathApi.join(libDir, 'tsserver.js')),
        probeFs.isFile(pathApi.join(libDir, 'typescript.js'))
      ])
      return hasTsServer || hasTypeScript ? { pathApi, tsPackageDir, libDir } : null
    })
  )
  const matched = checks.find((entry) => entry !== null)
  if (!matched) {
    return null
  }
  const version = await readTypeScriptPackageVersion(matched.tsPackageDir, matched.pathApi, probeFs)
  return {
    tsdkPath: matched.libDir,
    version,
    activeToolchainLabel: version ? `TypeScript ${version}` : `TypeScript ${matched.libDir}`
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
