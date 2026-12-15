import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { createInlineChatService, type InlineChatService } from './inline-chat-service'

const servicesByRuntime = new WeakMap<OrcaRuntimeService, InlineChatService>()
const disposedRuntimes = new WeakSet<OrcaRuntimeService>()

export function peekInlineChatService(runtime: OrcaRuntimeService): InlineChatService | undefined {
  return servicesByRuntime.get(runtime)
}

export function getInlineChatService(runtime: OrcaRuntimeService): InlineChatService {
  if (disposedRuntimes.has(runtime)) {
    throw new Error('InlineChatService is disposed for this runtime')
  }
  const existing = servicesByRuntime.get(runtime)
  if (existing) {
    return existing
  }
  const created = createInlineChatService({ runtime })
  servicesByRuntime.set(runtime, created)
  return created
}

/**
 * Lazily bind `InlineChatService` once `StructuredAgentSessionHost` is installed ONLY when
 * persisted `purpose === 'inline-chat'` records already exist (so orphan sweep and watchdog activate
 * without opening `inline-chats.db` for users who have never used inline chat).
 */
export function bindInlineChatServiceIfSessionsPresent(runtime: OrcaRuntimeService): void {
  if (disposedRuntimes.has(runtime) || servicesByRuntime.has(runtime)) {
    return
  }
  const host = getStructuredAgentSessionHost()
  if (!host) {
    return
  }
  const hasInlineChatSession = host.deps.store
    .listRecords()
    .some((record) => record.purpose === 'inline-chat')
  if (hasInlineChatSession) {
    getInlineChatService(runtime)
  }
}

export function disposeInlineChatService(runtime: OrcaRuntimeService): Promise<void> {
  disposedRuntimes.add(runtime)
  const existing = servicesByRuntime.get(runtime)
  if (!existing) {
    return Promise.resolve()
  }
  servicesByRuntime.delete(runtime)
  return existing.dispose()
}
