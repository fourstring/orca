import { readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import {
  isWindowsStylePath,
  normalizeHostFilesystemPath
} from '../descriptor-registry/lsp-project-root-resolver'
import {
  resolveWslLspBoundary,
  type WslLspUriTranslator
} from '../process-launch/wsl-lsp-uri-translator'

const COMPILE_COMMANDS_FILENAME = 'compile_commands.json'
const CMAKE_BUILD_PREFIX = 'cmake-build-'

const STATIC_RELATIVE_CANDIDATE_DIRS: readonly (readonly string[])[] = [
  [],
  ['build'],
  ['out'],
  ['out', 'Debug'],
  ['out', 'Release']
]

export type ClangdCompileCommandsProbeFs = {
  isFile(filePath: string): Promise<boolean>
  listSubdirectories(dirPath: string): Promise<readonly string[]>
}

export type ClangdCompileCommandsResult = {
  compileCommandsFile: string
  compileCommandsDir: string
  wireCompileCommandsDir: string
  cliArg: string
  activeToolchainLabel: string
  activeToolchainPath: string
}

const defaultClangdProbeFs: ClangdCompileCommandsProbeFs = {
  async isFile(filePath: string): Promise<boolean> {
    try {
      return (await stat(filePath)).isFile()
    } catch {
      return false
    }
  },
  async listSubdirectories(dirPath: string): Promise<readonly string[]> {
    try {
      const entries = await readdir(dirPath, { withFileTypes: true })
      const dirs: string[] = []
      for (const entry of entries) {
        if (entry.isDirectory()) {
          dirs.push(entry.name)
        } else if (entry.isSymbolicLink()) {
          const full = path.join(dirPath, entry.name)
          const isDir = await stat(full)
            .then((info) => info.isDirectory())
            .catch(() => false)
          if (isDir) {
            dirs.push(entry.name)
          }
        }
      }
      return dirs
    } catch {
      return []
    }
  }
}

function formatClangdToolchainLabel(relativeSegments: readonly string[]): string {
  if (relativeSegments.length === 0) {
    return COMPILE_COMMANDS_FILENAME
  }
  return `${COMPILE_COMMANDS_FILENAME} (${relativeSegments.join('/')})`
}

function translateCompileCommandsDirForWire(params: {
  compileCommandsDir: string
  projectRoot: string
  executionHostId?: string
  hostPlatform?: NodeJS.Platform
  uriTranslator?: WslLspUriTranslator | null
}): string {
  if (params.uriTranslator) {
    return params.uriTranslator.hostPathToGuestPath(params.compileCommandsDir)
  }
  const wslBoundary = resolveWslLspBoundary({
    executionHostId: params.executionHostId ?? LOCAL_EXECUTION_HOST_ID,
    projectRoot: params.projectRoot,
    hostPlatform: params.hostPlatform
  })
  return wslBoundary
    ? wslBoundary.translator.hostPathToGuestPath(params.compileCommandsDir)
    : params.compileCommandsDir
}

export async function locateClangdCompileCommands(params: {
  projectRoot: string
  executionHostId?: string
  hostPlatform?: NodeJS.Platform
  uriTranslator?: WslLspUriTranslator | null
  probeFs?: ClangdCompileCommandsProbeFs
}): Promise<ClangdCompileCommandsResult | null> {
  const normalizedRoot = normalizeHostFilesystemPath(params.projectRoot)
  if (!normalizedRoot) {
    return null
  }
  const pathApi = isWindowsStylePath(normalizedRoot) ? path.win32 : path.posix
  const probeFs = params.probeFs ?? defaultClangdProbeFs

  const staticCandidates = STATIC_RELATIVE_CANDIDATE_DIRS.map((segments) => {
    const dir = segments.length > 0 ? pathApi.join(normalizedRoot, ...segments) : normalizedRoot
    return {
      segments,
      dir,
      file: pathApi.join(dir, COMPILE_COMMANDS_FILENAME)
    }
  })

  const [staticHits, subdirs] = await Promise.all([
    Promise.all(staticCandidates.map((candidate) => probeFs.isFile(candidate.file))),
    probeFs.listSubdirectories(normalizedRoot)
  ])

  const staticMatchIndex = staticHits.findIndex(Boolean)
  let matched = staticMatchIndex !== -1 ? staticCandidates[staticMatchIndex] : null

  if (!matched) {
    const cmakeDirs = subdirs
      .filter((name) => name.toLowerCase().startsWith(CMAKE_BUILD_PREFIX))
      .sort((left, right) => left.localeCompare(right))
    if (cmakeDirs.length > 0) {
      const cmakeCandidates = cmakeDirs.map((dirName) => {
        const segments: readonly string[] = [dirName]
        const dir = pathApi.join(normalizedRoot, dirName)
        return {
          segments,
          dir,
          file: pathApi.join(dir, COMPILE_COMMANDS_FILENAME)
        }
      })
      const cmakeHits = await Promise.all(
        cmakeCandidates.map((candidate) => probeFs.isFile(candidate.file))
      )
      const cmakeMatchIndex = cmakeHits.findIndex(Boolean)
      if (cmakeMatchIndex !== -1) {
        matched = cmakeCandidates[cmakeMatchIndex]
      }
    }
  }

  if (!matched) {
    return null
  }

  const wireCompileCommandsDir = translateCompileCommandsDirForWire({
    compileCommandsDir: matched.dir,
    projectRoot: normalizedRoot,
    executionHostId: params.executionHostId,
    hostPlatform: params.hostPlatform,
    uriTranslator: params.uriTranslator
  })

  return {
    compileCommandsFile: matched.file,
    compileCommandsDir: matched.dir,
    wireCompileCommandsDir,
    cliArg: `--compile-commands-dir=${wireCompileCommandsDir}`,
    activeToolchainLabel: formatClangdToolchainLabel(matched.segments),
    activeToolchainPath: matched.file
  }
}
