// Per-runtime record distinguishing originally tabless background bot chats from chats whose tab was opened/closed.
import { createChatOrcaSessionIdResolver } from '../../orchestration/addressing/session-lineage/canonical-orca-session-id'

const createdBackgroundByRuntime = new WeakMap<object, Set<string>>()
const hadTabByRuntime = new WeakMap<object, Set<string>>()

function setFor(map: WeakMap<object, Set<string>>, runtime: object): Set<string> {
  let set = map.get(runtime)
  if (!set) {
    set = new Set()
    map.set(runtime, set)
  }
  return set
}

export function markBackgroundTablessSession(runtime: object, sessionId: string): void {
  if (hadTabByRuntime.get(runtime)?.has(sessionId)) {
    return
  }
  setFor(createdBackgroundByRuntime, runtime).add(sessionId)
}

export function markStructuredSessionHadTab(
  runtime: object,
  sessionId: string,
  rootSessionId = createChatOrcaSessionIdResolver()(sessionId)
): void {
  const created = createdBackgroundByRuntime.get(runtime)
  created?.delete(sessionId)
  if (rootSessionId) {
    created?.delete(rootSessionId)
  }
  const hadTab = setFor(hadTabByRuntime, runtime)
  hadTab.add(sessionId)
  if (rootSessionId) {
    hadTab.add(rootSessionId)
  }
}

export function wasCreatedBackgroundTablessSession(
  runtime: object,
  sessionId: string,
  rootSessionId?: string
): boolean {
  if (hadStructuredSessionTabInRuntime(runtime, sessionId, rootSessionId)) {
    return false
  }
  const created = createdBackgroundByRuntime.get(runtime)
  if (!created) {
    return false
  }
  return created.has(sessionId) || (rootSessionId !== undefined && created.has(rootSessionId))
}

export function hadStructuredSessionTabInRuntime(
  runtime: object,
  sessionId: string,
  rootSessionId?: string
): boolean {
  const hadTab = hadTabByRuntime.get(runtime)
  if (!hadTab) {
    return false
  }
  return hadTab.has(sessionId) || (rootSessionId !== undefined && hadTab.has(rootSessionId))
}
