import { isAbsolute, join, relative, resolve } from 'node:path'
import {
  isSafeAntigravityConversationId,
  resolveAntigravityAppDataDir
} from './antigravity-brain-paths'
import { AntigravityUnsafeStorePathError } from './antigravity-checkpoint-fork-contract'

export { AntigravityUnsafeStorePathError }

const WINDOWS_WSL_UNC_PREFIX =
  /^(?:(?:\\\\|\/\/)\?(?:\\|\/)UNC(?:\\|\/)|\\\\|\/\/)(?:wsl\.localhost|wsl\$)(?:\\|\/|$)/i

export type AntigravityConversationStorePaths = {
  appDataDir: string
  conversationsDir: string
  dbPath: string
  annotationsDir: string
  annotationPath: string
  brainDir: string
  brainConversationDir: string
  logsDir: string
  transcriptPath: string
  transcriptFullPath: string
}

export function isWindowsWslUncPath(
  filePath: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  return platform === 'win32' && WINDOWS_WSL_UNC_PREFIX.test(filePath)
}

export function assertSafeAntigravityConversationId(conversationId: string): void {
  if (!isSafeAntigravityConversationId(conversationId)) {
    throw new AntigravityUnsafeStorePathError(
      `Invalid Antigravity conversation ID: ${conversationId}`
    )
  }
}

function assertContainedPath(rootDir: string, candidatePath: string, label: string): void {
  const rel = relative(resolve(rootDir), resolve(candidatePath))
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
    throw new AntigravityUnsafeStorePathError(
      `Antigravity ${label} path escapes store root: ${candidatePath}`
    )
  }
}

export function resolveAntigravityConversationStorePaths(
  appDataDir: string,
  conversationId: string,
  platform: NodeJS.Platform = process.platform
): AntigravityConversationStorePaths {
  assertSafeAntigravityConversationId(conversationId)
  const conversationsDir = join(appDataDir, 'conversations')
  const dbPath = join(conversationsDir, `${conversationId}.db`)
  if (isWindowsWslUncPath(appDataDir, platform) || isWindowsWslUncPath(dbPath, platform)) {
    throw new AntigravityUnsafeStorePathError(
      'Refusing to open an Antigravity SQLite conversation database across a Windows WSL UNC path.'
    )
  }
  const annotationsDir = join(appDataDir, 'annotations')
  const annotationPath = join(annotationsDir, `${conversationId}.pbtxt`)
  const brainDir = join(appDataDir, 'brain')
  const brainConversationDir = join(brainDir, conversationId)
  const logsDir = join(brainConversationDir, '.system_generated', 'logs')

  assertContainedPath(conversationsDir, dbPath, 'database')
  assertContainedPath(annotationsDir, annotationPath, 'annotation')
  assertContainedPath(brainDir, brainConversationDir, 'brain')

  return {
    appDataDir,
    conversationsDir,
    dbPath,
    annotationsDir,
    annotationPath,
    brainDir,
    brainConversationDir,
    logsDir,
    transcriptPath: join(logsDir, 'transcript.jsonl'),
    transcriptFullPath: join(logsDir, 'transcript_full.jsonl')
  }
}

export function resolveAntigravityAppDataDirForLaunch(
  launch: { args: readonly string[]; env: Readonly<Record<string, string>> },
  fallbackHome?: string
): string {
  return resolveAntigravityAppDataDir(launch, fallbackHome)
}
