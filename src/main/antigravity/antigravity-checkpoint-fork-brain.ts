import { createReadStream, createWriteStream } from 'node:fs'
import { constants, copyFile, link, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { once } from 'node:events'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { isMissingFsError } from './antigravity-brain-paths'
import {
  resolveAntigravityConversationStorePaths,
  type AntigravityConversationStorePaths
} from './antigravity-conversation-store-paths'

const RUNTIME_SYSTEM_DIRS = new Set(['tasks', 'messages', 'subagents', 'swarm'])
const DIGIT_NAME = /^\d+$/

async function copyFileCloneFallback(src: string, dst: string): Promise<void> {
  await mkdir(dirname(dst), { recursive: true })
  try {
    await copyFile(src, dst, constants.COPYFILE_FICLONE)
  } catch {
    await copyFile(src, dst)
  }
}

async function hardlinkOrCopyFile(src: string, dst: string): Promise<void> {
  await mkdir(dirname(dst), { recursive: true })
  try {
    await link(src, dst)
  } catch {
    await copyFileCloneFallback(src, dst)
  }
}

async function copyTree(
  srcDir: string,
  dstDir: string,
  transferFile: (src: string, dst: string) => Promise<void>
): Promise<void> {
  await mkdir(dstDir, { recursive: true })
  const entries = await readdir(srcDir, { withFileTypes: true })
  for (const entry of entries) {
    const src = join(srcDir, entry.name)
    const dst = join(dstDir, entry.name)
    if (entry.isDirectory()) {
      await copyTree(src, dst, transferFile)
    } else if (entry.isFile()) {
      await transferFile(src, dst)
    }
  }
}

function parseStepIndexFromLine(
  line: string
): { valid: true; stepIndex: number | null } | { valid: false } {
  try {
    const parsed: unknown = JSON.parse(line)
    if (typeof parsed !== 'object' || parsed === null) {
      return { valid: false }
    }
    if (!('step_index' in parsed)) {
      return { valid: true, stepIndex: null }
    }
    const raw = parsed.step_index
    if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) {
      return { valid: true, stepIndex: raw }
    }
    if (typeof raw === 'string' && DIGIT_NAME.test(raw)) {
      return { valid: true, stepIndex: Number(raw) }
    }
    return { valid: true, stepIndex: null }
  } catch {
    return { valid: false }
  }
}

async function waitForStreamClose(stream: {
  closed?: boolean
  once: (event: 'close', listener: () => void) => unknown
}): Promise<void> {
  if (stream.closed) {
    return
  }
  await new Promise<void>((resolve) => {
    stream.once('close', () => resolve())
  })
}

/** Stream-copy JSONL lines with `step_index <= cutStepIdx`, stopping early once `> cutStepIdx`. */
async function truncateTranscriptJsonl(
  srcPath: string,
  dstPath: string,
  cutStepIdx: number
): Promise<boolean> {
  try {
    const st = await stat(srcPath)
    if (!st.isFile()) {
      return false
    }
  } catch (error) {
    if (isMissingFsError(error)) {
      return false
    }
    throw error
  }
  await mkdir(dirname(dstPath), { recursive: true })
  const input = createReadStream(srcPath, { encoding: 'utf8' })
  const output = createWriteStream(dstPath, { encoding: 'utf8' })
  const rl = createInterface({ input, crlfDelay: Infinity })
  let writeError: Error | null = null
  output.once('error', (error) => {
    writeError = error
  })
  let failed = false
  try {
    for await (const line of rl) {
      if (writeError) {
        throw writeError
      }
      const trimmed = line.trim()
      if (trimmed.length === 0) {
        continue
      }
      const parsed = parseStepIndexFromLine(trimmed)
      if (!parsed.valid) {
        continue
      }
      if (parsed.stepIndex !== null && parsed.stepIndex > cutStepIdx) {
        break
      }
      if (!output.write(`${line}\n`)) {
        await once(output, 'drain')
      }
    }
    if (writeError) {
      throw writeError
    }
    output.end()
    await waitForStreamClose(output)
    if (writeError) {
      throw writeError
    }
    return true
  } catch (error) {
    failed = true
    output.destroy()
    throw error
  } finally {
    rl.close()
    if (!input.closed) {
      input.destroy()
    }
    if (failed && !output.closed) {
      output.destroy()
    }
    // Wait for OS file descriptors to close before Windows directory rename or rollback unlink.
    await Promise.all([waitForStreamClose(input), waitForStreamClose(output)])
  }
}

async function stageSystemGeneratedDir(
  srcSystemDir: string,
  dstSystemDir: string,
  cutStepIdx: number
): Promise<void> {
  await mkdir(dstSystemDir, { recursive: true })
  const entries = await readdir(srcSystemDir, { withFileTypes: true })
  for (const entry of entries) {
    if (RUNTIME_SYSTEM_DIRS.has(entry.name)) {
      continue
    }
    const src = join(srcSystemDir, entry.name)
    const dst = join(dstSystemDir, entry.name)
    if (entry.name === 'steps' && entry.isDirectory()) {
      const stepDirs = await readdir(src, { withFileTypes: true })
      await mkdir(dst, { recursive: true })
      for (const stepDir of stepDirs) {
        if (!stepDir.isDirectory() || !DIGIT_NAME.test(stepDir.name)) {
          continue
        }
        if (Number(stepDir.name) <= cutStepIdx) {
          await copyTree(join(src, stepDir.name), join(dst, stepDir.name), hardlinkOrCopyFile)
        }
      }
      continue
    }
    if (entry.name === 'logs' && entry.isDirectory()) {
      await mkdir(dst, { recursive: true })
      await truncateTranscriptJsonl(
        join(src, 'transcript.jsonl'),
        join(dst, 'transcript.jsonl'),
        cutStepIdx
      )
      await truncateTranscriptJsonl(
        join(src, 'transcript_full.jsonl'),
        join(dst, 'transcript_full.jsonl'),
        cutStepIdx
      )
      continue
    }
    // Preserve any unknown non-runtime files/dirs isolated from source.
    if (entry.isDirectory()) {
      await copyTree(src, dst, copyFileCloneFallback)
    } else if (entry.isFile()) {
      await copyFileCloneFallback(src, dst)
    }
  }
}

export type StagedBrainAndAnnotations = {
  hasBrain: boolean
  hasAnnotation: boolean
}

export async function stageAntigravityBrainAndAnnotations(input: {
  sourcePaths: AntigravityConversationStorePaths
  tempBrainDir: string
  tempAnnotationPath: string
  cutStepIdx: number
}): Promise<StagedBrainAndAnnotations> {
  let hasAnnotation = false
  try {
    const st = await stat(input.sourcePaths.annotationPath)
    if (st.isFile()) {
      await copyFileCloneFallback(input.sourcePaths.annotationPath, input.tempAnnotationPath)
      hasAnnotation = true
    }
  } catch (error) {
    if (!isMissingFsError(error)) {
      throw error
    }
  }

  let hasBrain = false
  try {
    const st = await stat(input.sourcePaths.brainConversationDir)
    if (st.isDirectory()) {
      await mkdir(input.tempBrainDir, { recursive: true })
      const entries = await readdir(input.sourcePaths.brainConversationDir, { withFileTypes: true })
      for (const entry of entries) {
        const src = join(input.sourcePaths.brainConversationDir, entry.name)
        const dst = join(input.tempBrainDir, entry.name)
        if (entry.name === '.system_generated' && entry.isDirectory()) {
          await stageSystemGeneratedDir(src, dst, input.cutStepIdx)
        } else if (entry.isDirectory()) {
          await copyTree(src, dst, copyFileCloneFallback)
        } else if (entry.isFile()) {
          await copyFileCloneFallback(src, dst)
        }
      }
      hasBrain = true
    }
  } catch (error) {
    if (!isMissingFsError(error)) {
      throw error
    }
  }
  return { hasBrain, hasAnnotation }
}

const CLEANUP_RM_OPTIONS = { force: true, maxRetries: 5, retryDelay: 80 } as const

async function sweepForkTempEntries(dirPath: string, tempPrefix: string): Promise<void> {
  let names: string[]
  try {
    names = await readdir(dirPath)
  } catch {
    return
  }
  await Promise.all(
    names
      .filter((name) => name.startsWith(tempPrefix))
      .map((name) =>
        rm(join(dirPath, name), { ...CLEANUP_RM_OPTIONS, recursive: true }).catch(() => undefined)
      )
  )
}

/** Remove final and staged `.orca-fork-<sessionId>-*` files for a forked conversation ID. */
export async function cleanupAntigravityForkFiles(
  appDataDir: string,
  sessionId: string
): Promise<void> {
  const paths = resolveAntigravityConversationStorePaths(appDataDir, sessionId)
  const tempPrefix = `.orca-fork-${sessionId}-`
  await Promise.all([
    rm(paths.dbPath, CLEANUP_RM_OPTIONS).catch(() => undefined),
    rm(`${paths.dbPath}-wal`, CLEANUP_RM_OPTIONS).catch(() => undefined),
    rm(`${paths.dbPath}-shm`, CLEANUP_RM_OPTIONS).catch(() => undefined),
    rm(paths.annotationPath, CLEANUP_RM_OPTIONS).catch(() => undefined),
    rm(paths.brainConversationDir, { ...CLEANUP_RM_OPTIONS, recursive: true }).catch(
      () => undefined
    ),
    sweepForkTempEntries(paths.conversationsDir, tempPrefix),
    sweepForkTempEntries(paths.annotationsDir, tempPrefix),
    sweepForkTempEntries(paths.brainDir, tempPrefix)
  ])
}
