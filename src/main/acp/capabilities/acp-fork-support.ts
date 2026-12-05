import type { AgentSessionOptionsResult } from '../../../shared/agent-session/options/protocol/agent-session-options-result'
import type { InitializeResponse } from '../generated/acp-protocol.generated'

type ForkSupport = NonNullable<AgentSessionOptionsResult['forkSupport']>
const versions = new Map<string, string | null>()
const observations = new Map<string, { version: string; support: ForkSupport }>()
const checkpointUnsupportedVersions = new Map<string, string | null>()

/** Discovery belongs to the checked release; an upgrade cannot inherit its negative verdict. */
export function noteAcpForkVersion(agent: string, version: string | null): void {
  if (versions.get(agent) !== version) {
    observations.delete(agent)
    checkpointUnsupportedVersions.delete(agent)
  }
  versions.set(agent, version)
}

export function observeAcpCheckpointForkUnsupported(agent: string): void {
  checkpointUnsupportedVersions.set(agent, versions.get(agent) ?? null)
}

export function isAcpCheckpointForkUnsupported(agent: string): boolean {
  if (!checkpointUnsupportedVersions.has(agent)) {
    return false
  }
  return checkpointUnsupportedVersions.get(agent) === (versions.get(agent) ?? null)
}

export function resetAcpCheckpointForkUnsupportedForTest(agent?: string): void {
  if (agent) {
    checkpointUnsupportedVersions.delete(agent)
  } else {
    checkpointUnsupportedVersions.clear()
  }
}

export function acpInitializeForkSupport(initialized: InitializeResponse): ForkSupport {
  return initialized.agentCapabilities?.sessionCapabilities?.fork != null
    ? 'supported'
    : 'unsupported'
}

export function observeAcpForkSupport(agent: string, initialized: InitializeResponse): void {
  const version = versions.get(agent) ?? initialized.agentInfo?.version
  if (version) {
    versions.set(agent, version)
    observations.set(agent, { version, support: acpInitializeForkSupport(initialized) })
  }
}

export function readAcpForkSupport(agent: string): ForkSupport {
  const observed = observations.get(agent)
  const version = versions.get(agent)
  return observed && (version === undefined || version === observed.version)
    ? observed.support
    : 'unknown'
}
