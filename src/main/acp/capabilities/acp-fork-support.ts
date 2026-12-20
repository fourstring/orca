import type { AgentSessionObservedForkSupport } from '../../../shared/agent-session/agent-session-model-catalog-wire'
import type { AgentSessionOptionsResult } from '../../../shared/agent-session/options/protocol/agent-session-options-result'
import type { InitializeResponse } from '../generated/acp-protocol.generated'

type ForkSupport = NonNullable<AgentSessionOptionsResult['forkSupport']>
type AcpForkSupportListener = (agent: string) => void

const versions = new Map<string, string | null>()
const observations = new Map<
  string,
  { version: string; support: AgentSessionObservedForkSupport }
>()
const checkpointUnsupportedVersions = new Map<string, string | null>()
const versionChangedPendingObservation = new Set<string>()
const listeners = new Set<AcpForkSupportListener>()

function notifyForkSupportChanged(agent: string): void {
  for (const listener of Array.from(listeners)) {
    listener(agent)
  }
}

export function onAcpForkSupportChanged(listener: AcpForkSupportListener): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function acpForkRequiresRuntimeDiscovery(
  fork: 'tip' | 'checkpoint' | 'portable' | false | undefined,
  isAcpTransport: boolean,
  portableFork?: boolean
): boolean {
  return (
    fork !== 'portable' &&
    !portableFork &&
    (fork === 'tip' || (fork === 'checkpoint' && isAcpTransport))
  )
}

/** Discovery belongs to the checked release; an upgrade cannot inherit its negative verdict. */
export function noteAcpForkVersion(agent: string, version: string | null): void {
  const previous = versions.get(agent)
  const beforeSupport = readAcpForkSupport(agent)
  const beforeCheckpointUnsupported = isAcpCheckpointForkUnsupported(agent)
  if (previous !== version) {
    observations.delete(agent)
    if (previous !== undefined && previous !== null) {
      checkpointUnsupportedVersions.delete(agent)
      versionChangedPendingObservation.add(agent)
    } else if (version !== null && checkpointUnsupportedVersions.get(agent) === null) {
      checkpointUnsupportedVersions.set(agent, version)
    }
  }
  versions.set(agent, version)
  if (
    beforeSupport !== readAcpForkSupport(agent) ||
    beforeCheckpointUnsupported !== isAcpCheckpointForkUnsupported(agent)
  ) {
    notifyForkSupportChanged(agent)
  }
}

export function observeAcpCheckpointForkUnsupported(agent: string): void {
  const before = isAcpCheckpointForkUnsupported(agent)
  checkpointUnsupportedVersions.set(agent, versions.get(agent) ?? null)
  if (!before && isAcpCheckpointForkUnsupported(agent)) {
    notifyForkSupportChanged(agent)
  }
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

export function resetAcpForkSupportForTest(agent?: string): void {
  if (agent) {
    versions.delete(agent)
    observations.delete(agent)
    checkpointUnsupportedVersions.delete(agent)
    versionChangedPendingObservation.delete(agent)
  } else {
    versions.clear()
    observations.clear()
    checkpointUnsupportedVersions.clear()
    versionChangedPendingObservation.clear()
  }
}

export function acpInitializeForkSupport(
  initialized: InitializeResponse
): AgentSessionObservedForkSupport {
  return initialized.agentCapabilities?.sessionCapabilities?.fork != null
    ? 'supported'
    : 'unsupported'
}

export function observeAcpForkSupport(
  agent: string,
  initialized: InitializeResponse
): AgentSessionObservedForkSupport {
  const support = acpInitializeForkSupport(initialized)
  const version = versions.get(agent) ?? initialized.agentInfo?.version
  if (version) {
    const beforeSupport = readAcpForkSupport(agent)
    const beforeCheckpointUnsupported = isAcpCheckpointForkUnsupported(agent)
    if (checkpointUnsupportedVersions.get(agent) === null) {
      checkpointUnsupportedVersions.set(agent, version)
    }
    versions.set(agent, version)
    versionChangedPendingObservation.delete(agent)
    observations.set(agent, { version, support })
    if (
      beforeSupport !== readAcpForkSupport(agent) ||
      beforeCheckpointUnsupported !== isAcpCheckpointForkUnsupported(agent)
    ) {
      notifyForkSupportChanged(agent)
    }
  }
  return support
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
  portableFork?: boolean,
  catalogSupport?: AgentSessionObservedForkSupport
): Pick<AgentSessionOptionsResult, 'forkSupport' | 'forkScope'> {
  const isAcpCheckpoint = fork === 'checkpoint' && isAcpTransport
  const knownLive = liveSupport && liveSupport !== 'unknown' ? liveSupport : undefined
  const observed = readAcpForkSupport(agent)
  const persisted = !versionChangedPendingObservation.has(agent) ? catalogSupport : undefined
  return {
    forkSupport:
      fork === 'portable' || portableFork
        ? 'supported'
        : acpForkRequiresRuntimeDiscovery(fork, isAcpTransport, portableFork)
          ? (knownLive ?? (observed !== 'unknown' ? observed : undefined) ?? persisted ?? 'unknown')
          : fork === 'checkpoint'
            ? 'supported'
            : 'unsupported',
    ...(isAcpCheckpoint && isAcpCheckpointForkUnsupported(agent)
      ? { forkScope: 'tip' as const }
      : {})
  }
}
