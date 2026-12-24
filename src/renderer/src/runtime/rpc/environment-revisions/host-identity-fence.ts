import type { HostRoute } from '../targets/runtime-client-target'
import { parseExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { parseRelayedWslHostEnvironmentId } from '../../../../../shared/remote-runtime/relay/relayed-wsl-host-id'
import {
  readAnsweredRelayedWslMachines,
  relayedWslHostsSnapshot
} from '../../../../../shared/remote-runtime/relay/relayed-wsl-hosts'
import { runtimeEnvironmentPairingId } from '../../hosts/teammate-views/teammate-view-environment'
import {
  getRuntimeEnvironmentRegistration,
  getRuntimeEnvironmentRevision,
  resolveContinuedRuntimeEnvironmentRevision,
  type RuntimeEnvironmentRegistration
} from './runtime-environment-revision'
import { getEnvironmentSshTargetConnectionGeneration } from '../../../store/slices/ssh/runtime-environment-ssh'
import { getLocalSshTargetConnectionGeneration } from '../../../store/slices/ssh/create-ssh-slice'
import { getRuntimeEnvironmentConnectionGeneration } from '../../../store/slices/runtime-status/runtime-status-connection-generation'

/** Fence by pairing/runtime incarnation and SSH target generation, not unrelated catalog/connection churn. */
export type HostIdentityFence = {
  route: HostRoute
  pairingRevision: number | undefined
  pairingRegistration?: RuntimeEnvironmentRegistration
  runtimeConnectionGeneration: number | null
  parentConnectionGeneration?: number | null
  relayedSubHostDistro?: string | null
  relayedSubHostWasListed?: boolean
  sshTargetConnectionGeneration: number | null
}

function sshTargetConnectionGeneration(route: HostRoute): number | null {
  const place = parseExecutionHostId(route.at)
  if (place?.kind !== 'ssh') {
    return null
  }
  return route.target.kind === 'environment'
    ? getEnvironmentSshTargetConnectionGeneration(route.target.environmentId, place.targetId)
    : getLocalSshTargetConnectionGeneration(place.targetId)
}

export function captureHostIdentityFence(route: HostRoute): HostIdentityFence {
  const environmentId = route.target.kind === 'environment' ? route.target.environmentId : null
  const relayed = environmentId ? parseRelayedWslHostEnvironmentId(environmentId) : null
  const pairingEnvId = environmentId ? runtimeEnvironmentPairingId(environmentId) : null
  const relayedView =
    relayed && environmentId ? relayedWslHostsSnapshot().get(environmentId) : undefined
  return {
    route,
    pairingRevision: pairingEnvId ? getRuntimeEnvironmentRevision(pairingEnvId) : undefined,
    pairingRegistration: pairingEnvId ? getRuntimeEnvironmentRegistration(pairingEnvId) : undefined,
    runtimeConnectionGeneration: environmentId
      ? getRuntimeEnvironmentConnectionGeneration(environmentId)
      : null,
    parentConnectionGeneration: relayed
      ? getRuntimeEnvironmentConnectionGeneration(relayed.pairedEnvironmentId)
      : null,
    relayedSubHostDistro: relayed ? (relayedView?.distro ?? null) : null,
    relayedSubHostWasListed: relayed ? relayedView !== undefined : false,
    sshTargetConnectionGeneration: sshTargetConnectionGeneration(route)
  }
}

function isRelayedSubHostContinued(fence: HostIdentityFence, environmentId: string): boolean {
  const relayed = parseRelayedWslHostEnvironmentId(environmentId)
  if (!relayed) {
    return true
  }
  const currentView = relayedWslHostsSnapshot().get(environmentId)
  const parentAnsweredList = readAnsweredRelayedWslMachines().has(relayed.pairedEnvironmentId)
  if ((parentAnsweredList || fence.relayedSubHostWasListed) && !currentView) {
    return false
  }
  if (
    fence.relayedSubHostDistro !== null &&
    fence.relayedSubHostDistro !== undefined &&
    currentView &&
    currentView.distro !== fence.relayedSubHostDistro
  ) {
    return false
  }
  return true
}

/** The same machine, across reconnects: only a re-pair to a different machine changes it. */
export function isHostIdentityContinued(fence: HostIdentityFence): boolean {
  const { route } = fence
  if (route.target.kind !== 'environment') {
    return true
  }
  const { environmentId } = route.target
  const relayed = parseRelayedWslHostEnvironmentId(environmentId)
  const pairingEnvId = runtimeEnvironmentPairingId(environmentId)
  if (pairingEnvId === null) {
    return true
  }
  const currentRev = getRuntimeEnvironmentRevision(pairingEnvId)
  if (relayed && (fence.pairingRevision === undefined || currentRev === undefined)) {
    return false
  }
  if (fence.pairingRevision !== undefined) {
    if (
      currentRev === undefined ||
      resolveContinuedRuntimeEnvironmentRevision(pairingEnvId, fence.pairingRevision) !== currentRev
    ) {
      return false
    }
    if (
      currentRev === fence.pairingRevision &&
      fence.pairingRegistration !== undefined &&
      getRuntimeEnvironmentRegistration(pairingEnvId) !== fence.pairingRegistration
    ) {
      return false
    }
  } else if (currentRev !== undefined) {
    return false
  }
  // Why continuity: a re-pair proven to be the same machine keeps the identity.
  return isRelayedSubHostContinued(fence, environmentId)
}

export function isHostIdentityFenceCurrent(fence: HostIdentityFence): boolean {
  const { route } = fence
  const relayed =
    route.target.kind === 'environment'
      ? parseRelayedWslHostEnvironmentId(route.target.environmentId)
      : null
  return (
    isHostIdentityContinued(fence) &&
    (route.target.kind !== 'environment' ||
      (getRuntimeEnvironmentConnectionGeneration(route.target.environmentId) ===
        fence.runtimeConnectionGeneration &&
        (fence.parentConnectionGeneration === null ||
          fence.parentConnectionGeneration === undefined ||
          (relayed !== null &&
            getRuntimeEnvironmentConnectionGeneration(relayed.pairedEnvironmentId) ===
              fence.parentConnectionGeneration)))) &&
    sshTargetConnectionGeneration(route) === fence.sshTargetConnectionGeneration
  )
}
