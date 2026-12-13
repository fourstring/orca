import { access } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { hasAppEnvironment } from '../../shared/app-lifecycle/app-environment'
import { journalDomainDatabasePath } from '../native-chat/agent-session-journal/database/journal-host-database'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { getProfileUserDataPath } from '../orca-profiles/profile-storage-paths'
import type { InlineChatObservedHost } from './inline-chat-host-observer'
import { defaultInlineChatDomainDbPath } from './inline-chat-provider-handle-index'

export const INLINE_CHAT_DATABASE_FILENAME = 'inline-chats.db'

export type InlineChatRuntimePathConfig = {
  dbPath?: string
  domainDbPath?: string | null
  getHost?: () => InlineChatObservedHost | null
  platform: NodeJS.Platform
}

export async function inlineChatFileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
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
