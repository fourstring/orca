import type { AgentSessionOptionsResult } from '../../../shared/agent-session/options/protocol/agent-session-options-result'
import type { InitializeResponse } from '../generated/acp-protocol.generated'

type ForkSupport = NonNullable<AgentSessionOptionsResult['forkSupport']>
const versions = new Map<string, string | null>()
const observations = new Map<string, { version: string; support: ForkSupport }>()
const checkpointUnsupportedVersions = new Map<string, string | null>()

/** Discovery belongs to the checked release; an upgrade cannot inherit its negative verdict. */
export function noteAcpForkVersion(agent: string, version: string | null): void {
  const previous = versions.get(agent)
  if (previous !== version) {
    observations.delete(agent)
    if (previous !== undefined && previous !== null) {
      checkpointUnsupportedVersions.delete(agent)
    } else if (version !== null && checkpointUnsupportedVersions.get(agent) === null) {
      checkpointUnsupportedVersions.set(agent, version)
    }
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
    if (checkpointUnsupportedVersions.get(agent) === null) {
      checkpointUnsupportedVersions.set(agent, version)
    }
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

export function resolveAcpForkOptions(
  agent: string,
  fork: 'tip' | 'checkpoint' | 'portable' | false | undefined,
  isAcpTransport: boolean,
  liveSupport: AgentSessionOptionsResult['forkSupport'],
  portableFork?: boolean
): Pick<AgentSessionOptionsResult, 'forkSupport' | 'forkScope'> {
  const isAcpCheckpoint = fork === 'checkpoint' && isAcpTransport
  return {
    forkSupport:
      fork === 'portable' || portableFork
        ? 'supported'
        : fork === 'tip' || isAcpCheckpoint
          ? (liveSupport ?? readAcpForkSupport(agent))
          : fork === 'checkpoint'
            ? 'supported'
            : 'unsupported',
    ...(isAcpCheckpoint && isAcpCheckpointForkUnsupported(agent)
      ? { forkScope: 'tip' as const }
      : {})
  }
}
