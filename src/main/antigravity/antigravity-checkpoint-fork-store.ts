// Worker-only orchestrator: retries SQLITE_BUSY, stages brain/annotations, commits atomically, rolls back cleanly.

import { randomBytes } from 'node:crypto'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isMissingFsError } from './antigravity-brain-paths'
import {
  cleanupAntigravityForkFiles,
  stageAntigravityBrainAndAnnotations
} from './antigravity-checkpoint-fork-brain'
import {
  AntigravityForkBoundaryError,
  AntigravityForkBusyError,
  AntigravitySchemaUnsupportedError,
  AntigravityUnsafeStorePathError,
  type AntigravityCheckpointForkRequest,
  type AntigravityCheckpointForkResult
} from './antigravity-checkpoint-fork-contract'
import {
  cloneTruncatedAntigravityDatabase,
  type ClonedAntigravityDbCounts
} from './antigravity-checkpoint-fork-sqlite'
import { resolveAntigravityConversationStorePaths } from './antigravity-conversation-store-paths'

const SQLITE_BUSY_RETRY_DELAYS_MS = [40, 100, 200] as const

function isSqliteBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /SQLITE_BUSY|database is locked|database table is locked/i.test(message)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath)
    return true
  } catch (error) {
    if (isMissingFsError(error)) {
      return false
    }
    throw error
  }
}

export async function executeAntigravityCheckpointFork(
  request: AntigravityCheckpointForkRequest
): Promise<AntigravityCheckpointForkResult> {
  if (!Number.isSafeInteger(request.cutStepIdx) || request.cutStepIdx < 0) {
    return {
      ok: false,
      code: 'boundary_invalid',
      message: `Invalid Antigravity cutoff step index: ${request.cutStepIdx}`
    }
  }
  if (request.newSessionId === request.sourceSessionId) {
    return {
      ok: false,
      code: 'target_exists',
      message: 'Target Antigravity session ID must differ from source session ID.'
    }
  }
  let sourcePaths
  let targetPaths
  try {
    sourcePaths = resolveAntigravityConversationStorePaths(
      request.appDataDir,
      request.sourceSessionId
    )
    targetPaths = resolveAntigravityConversationStorePaths(request.appDataDir, request.newSessionId)
  } catch (error) {
    return {
      ok: false,
      code: error instanceof AntigravityUnsafeStorePathError ? 'unsafe_path' : 'io_error',
      message: error instanceof Error ? error.message : String(error)
    }
  }

  try {
    const existingTargets = await Promise.all([
      pathExists(targetPaths.dbPath),
      pathExists(targetPaths.brainConversationDir),
      pathExists(targetPaths.annotationPath)
    ])
    if (existingTargets.some(Boolean)) {
      return {
        ok: false,
        code: 'target_exists',
        message: `Refusing to overwrite existing Antigravity conversation: ${request.newSessionId}`
      }
    }
  } catch (error) {
    return {
      ok: false,
      code: 'io_error',
      message: error instanceof Error ? error.message : String(error)
    }
  }

  try {
    const st = await stat(sourcePaths.dbPath)
    if (!st.isFile()) {
      return {
        ok: false,
        code: 'source_missing',
        message: `Antigravity conversation database is missing: ${sourcePaths.dbPath}`
      }
    }
  } catch (error) {
    return {
      ok: false,
      code: isMissingFsError(error) ? 'source_missing' : 'io_error',
      message: error instanceof Error ? error.message : String(error)
    }
  }

  const rand = randomBytes(6).toString('hex')
  const tempDbPath = join(
    targetPaths.conversationsDir,
    `.orca-fork-${request.newSessionId}-${rand}.db`
  )
  const tempBrainDir = join(targetPaths.brainDir, `.orca-fork-${request.newSessionId}-${rand}`)
  const tempAnnotationPath = join(
    targetPaths.annotationsDir,
    `.orca-fork-${request.newSessionId}-${rand}.pbtxt`
  )

  try {
    await mkdir(targetPaths.conversationsDir, { recursive: true })
    let counts: ClonedAntigravityDbCounts | null = null
    for (let attempt = 0; ; attempt += 1) {
      try {
        counts = cloneTruncatedAntigravityDatabase({
          sourceDbPath: sourcePaths.dbPath,
          tempDbPath,
          sourceSessionId: request.sourceSessionId,
          newSessionId: request.newSessionId,
          cutStepIdx: request.cutStepIdx
        })
        break
      } catch (error) {
        await rm(tempDbPath, { force: true }).catch(() => undefined)
        if (!isSqliteBusyError(error)) {
          throw error
        }
        const delayMs = SQLITE_BUSY_RETRY_DELAYS_MS[attempt]
        if (delayMs === undefined) {
          throw new AntigravityForkBusyError(
            'Antigravity conversation database is busy after retries.'
          )
        }
        await sleep(delayMs)
      }
    }

    const staged = await stageAntigravityBrainAndAnnotations({
      sourcePaths,
      tempBrainDir,
      tempAnnotationPath,
      cutStepIdx: request.cutStepIdx
    })

    if (staged.hasAnnotation) {
      await mkdir(targetPaths.annotationsDir, { recursive: true })
      await rename(tempAnnotationPath, targetPaths.annotationPath)
    }
    if (staged.hasBrain) {
      await mkdir(targetPaths.brainDir, { recursive: true })
      await rename(tempBrainDir, targetPaths.brainConversationDir)
    }
    await rename(tempDbPath, targetPaths.dbPath)

    return {
      ok: true,
      newSessionId: request.newSessionId,
      cutStepIdx: request.cutStepIdx,
      ...counts!
    }
  } catch (error) {
    await Promise.all([
      rm(tempDbPath, { force: true }).catch(() => undefined),
      rm(`${tempDbPath}-wal`, { force: true }).catch(() => undefined),
      rm(`${tempDbPath}-shm`, { force: true }).catch(() => undefined),
      rm(tempBrainDir, { recursive: true, force: true }).catch(() => undefined),
      rm(tempAnnotationPath, { force: true }).catch(() => undefined),
      cleanupAntigravityForkFiles(request.appDataDir, request.newSessionId)
    ])
    const message = error instanceof Error ? error.message : String(error)
    if (error instanceof AntigravitySchemaUnsupportedError) {
      return { ok: false, code: 'schema_unsupported', message }
    }
    if (error instanceof AntigravityForkBoundaryError) {
      return { ok: false, code: 'boundary_invalid', message }
    }
    if (error instanceof AntigravityForkBusyError) {
      return { ok: false, code: 'sqlite_busy', message }
    }
    if (error instanceof AntigravityUnsafeStorePathError) {
      return { ok: false, code: 'unsafe_path', message }
    }
    return { ok: false, code: 'io_error', message }
  }
}
