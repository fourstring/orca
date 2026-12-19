import { access, stat } from 'node:fs/promises'
import { dirname, join, posix, resolve, win32 } from 'node:path'
import { hasAppEnvironment } from '../../shared/app-lifecycle/app-environment'
import { splitOpenCodeSqliteCandidate } from '../../shared/agent-session/lifecycle/provider-handles/opencode-sqlite-session-path'
import { isPosixAbsolutePath as looksLikePosixAbsolutePath } from '../../shared/file-access/cross-platform-path'
import { foldWslUncPathCaseInsensitiveParts } from '../../shared/file-access/wsl-paths'
import { codexRolloutThreadId } from '../codex/history/cleanup/codex-rollout-names'
import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { getProfileUserDataPath } from '../orca-profiles/profile-storage-paths'
import type { InlineChatObservedHost } from './inline-chat-host-observer'
import { defaultInlineChatDomainDbPath } from './inline-chat-provider-handle-index'
import { isWindowsFlavor, stripTrailingSlash } from './inline-chat-repo-identity-paths'

export const INLINE_CHAT_DATABASE_FILENAME = 'inline-chats.db'

export type InlineChatRuntimePathConfig = {
  dbPath?: string
  domainDbPath?: string | null
  getHost?: () => InlineChatObservedHost | null
  platform: NodeJS.Platform
}

function isEnoentError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT'
}

export async function inlineChatFileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

/** Returns `{ dev:ino }` when present or `null` ONLY on confirmed ENOENT; propagates access/I/O errors. */
export async function checkInlineChatFileIdentityStrict(filePath: string): Promise<string | null> {
  try {
    const info = await stat(filePath, { bigint: true })
    return `${info.dev.toString()}:${info.ino.toString()}`
  } catch (error) {
    if (isEnoentError(error)) {
      return null
    }
    throw error
  }
}

/** Returns false ONLY on confirmed ENOENT; propagates access denied / I/O / invalid path errors. */
export async function checkInlineChatFileExistsStrict(filePath: string): Promise<boolean> {
  return (await checkInlineChatFileIdentityStrict(filePath)) !== null
}

export function resolveInlineChatDbPath(
  config: Pick<InlineChatRuntimePathConfig, 'dbPath'>
): string {
  if (config.dbPath) {
    return config.dbPath
  }
  if (!hasAppEnvironment()) {
    throw new Error('Cannot resolve default inline-chats.db path before app environment is ready')
  }
  return join(getProfileUserDataPath(), INLINE_CHAT_DATABASE_FILENAME)
}

export function isInlineChatHostInSameRuntime(
  config: Pick<InlineChatRuntimePathConfig, 'dbPath' | 'getHost' | 'platform'>,
  host: InlineChatObservedHost
): boolean {
  if (config.getHost !== undefined) {
    return true
  }
  const hostStateDir = host.deps.journalDatabase?.stateDirectory
  if (!hostStateDir) {
    return false
  }
  try {
    const dbPath = resolveInlineChatDbPath(config)
    const norm = (dir: string) =>
      config.platform === 'win32' ? resolve(dir).toLowerCase() : resolve(dir)
    return dbPath !== ':memory:' && norm(dirname(dbPath)) === norm(hostStateDir)
  } catch {
    return false
  }
}

export function getInlineChatSameRuntimeHost(
  config: Pick<InlineChatRuntimePathConfig, 'dbPath' | 'getHost' | 'platform'>
): InlineChatObservedHost | null {
  const candidate = (config.getHost ?? getStructuredAgentSessionHost)()
  return candidate && isInlineChatHostInSameRuntime(config, candidate) ? candidate : null
}

export function resolveInlineChatDomainDbPath(config: InlineChatRuntimePathConfig): string | null {
  if (config.domainDbPath !== undefined) {
    return config.domainDbPath
  }
  const host = getInlineChatSameRuntimeHost(config)
  if (host?.deps.journalDatabase?.stateDirectory) {
    return journalDomainDatabasePath(host.deps.journalDatabase.stateDirectory)
  }
  if (config.dbPath && config.dbPath !== ':memory:') {
    return journalDomainDatabasePath(dirname(config.dbPath))
  }
  return defaultInlineChatDomainDbPath()
}

function pushDelimitedSuffixes(target: Set<string>, value: string, delimiter: '-' | '_'): void {
  target.add(value)
  for (let i = value.indexOf(delimiter); i !== -1; i = value.indexOf(delimiter, i + 1)) {
    if (i + 1 < value.length) {
      target.add(value.slice(i + 1))
    }
  }
}

/** Extract lowercased provider-session ID candidates from a transcript file path. */
export function extractInlineChatTranscriptCandidateIds(
  agent: string,
  filePath: string
): readonly string[] {
  const sqliteCandidate = splitOpenCodeSqliteCandidate(filePath, 'any')
  if (sqliteCandidate) {
    return [sqliteCandidate.sessionId.toLowerCase()]
  }
  const segments = filePath.split(/[\\/]/)
  const fileName = segments.at(-1) ?? ''
  if (agent === 'claude') {
    const lowerName = fileName.toLowerCase()
    return [
      ...(lowerName.endsWith('.jsonl') ? [lowerName.slice(0, -6)] : []),
      ...segments
        .slice(-3, -1)
        .filter(Boolean)
        .map((segment) => segment.toLowerCase())
    ]
  }
  if (agent === 'codex') {
    const normalized = fileName.replace(/\.orca-legacy-copy\.[^.\\/]+$/i, '')
    const threadId = codexRolloutThreadId(normalized)
    if (threadId !== null) {
      return [threadId]
    }
    const base = normalized.replace(/(?:\.jsonl)?(?:\.zst)?$/i, '').toLowerCase()
    const candidates = new Set<string>([base])
    pushDelimitedSuffixes(candidates, base.split('_')[0] ?? base, '-')
    return [...candidates]
  }
  const base = fileName.replace(/\.(?:jsonl(?:\.zst)?|json|db)$/i, '').toLowerCase()
  const parentDir = segments.at(-2)?.toLowerCase()
  const candidates = new Set<string>(parentDir ? [parentDir] : [])
  pushDelimitedSuffixes(candidates, base, '-')
  pushDelimitedSuffixes(candidates, base, '_')
  return [...candidates]
}

export function containsControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) {
      return true
    }
  }
  return false
}

export function splitParentAndBase(pathValue: string): { parent: string; base: string } | null {
  const pathApi = isWindowsFlavor(pathValue) ? win32 : posix
  const normalized = pathApi.normalize(pathValue)
  const parent = pathApi.dirname(normalized)
  return parent === normalized ? null : { parent, base: pathApi.basename(normalized) }
}

export function joinWithPathFlavor(baseDir: string, posixRelative: string): string {
  const segments = posixRelative.split('/').filter(Boolean)
  if (segments.length === 0) {
    return baseDir
  }
  return (isWindowsFlavor(baseDir) ? win32 : posix).join(baseDir, ...segments)
}

function sliceTailPastSegments(
  rootSegments: readonly string[],
  candidateCompareSegments: readonly string[],
  candidateOriginalSegments: readonly string[]
): string | null {
  if (candidateCompareSegments.length < rootSegments.length) {
    return null
  }
  for (let index = 0; index < rootSegments.length; index += 1) {
    if (candidateCompareSegments[index] !== rootSegments[index]) {
      return null
    }
  }
  return candidateOriginalSegments.slice(rootSegments.length).join('/')
}

/** Compare by path segments so Unicode case-folding length changes (e.g. U+0130 -> i+U+0307) never corrupt tails. */
export function relativeInsideCaseInsensitivePosixRoot(
  rootPath: string,
  candidatePath: string
): string | null {
  if (!looksLikePosixAbsolutePath(rootPath) || !looksLikePosixAbsolutePath(candidatePath)) {
    return null
  }
  const rootSegments = stripTrailingSlash(posix.normalize(rootPath))
    .normalize('NFC')
    .split('/')
    .filter(Boolean)
    .map((segment) => segment.toLowerCase())
  const originalSegments = stripTrailingSlash(posix.normalize(candidatePath))
    .normalize('NFC')
    .split('/')
    .filter(Boolean)
  const compareSegments = originalSegments.map((segment) => segment.toLowerCase())
  return sliceTailPastSegments(rootSegments, compareSegments, originalSegments)
}

/** Compare WSL UNC paths folding share/distro/drvfs segments while preserving original tail casing. */
export function relativeInsideWslUncRoot(rootPath: string, candidatePath: string): string | null {
  const foldedRoot = foldWslUncPathCaseInsensitiveParts(win32.normalize(rootPath))
  const foldedCandidate = foldWslUncPathCaseInsensitiveParts(win32.normalize(candidatePath))
  if (!foldedRoot || !foldedCandidate) {
    return null
  }
  const rootSegments = foldedRoot.split('/').filter(Boolean)
  const compareSegments = foldedCandidate.split('/').filter(Boolean)
  const originalSegments = win32
    .normalize(candidatePath)
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
  return sliceTailPastSegments(rootSegments, compareSegments, originalSegments)
}
