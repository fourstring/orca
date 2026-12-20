import type { NodeRuntimeTarget } from '../../../shared/node-runtime/node-runtime-pin'
import type { ServeReadiness } from '../../server/serve-readiness'
import { joinRemotePath } from '../../ssh/remote-host/ssh-remote-platform'
import {
  isContentVersionedOrcadSlotVersion,
  orcadSlotVersionFromPath
} from '../activation/orcad-activation-record'
import { readOrcadActivationRecord } from '../activation/orcad-activation-record-store'
import {
  orcadSlotDir,
  resolveOrcadSlotIdentity,
  type OrcadSlotOptions
} from '../activation/orcad-recovery-slot'
import { probeActiveOrcadReadiness } from '../activation/orcad-active-readiness'
import { gcOldOrcadVersions } from '../install/orcad-remote-gc'
import { nodeRuntimeStorePins } from '../install/pinned-runtime-host-target'
import { RELAY_REMOTE_DIR } from '../install/remote-install-root'

/** null proves no daemon; undefined means its version is unknown. */
export function provenLiveDaemonVersion(readiness: ServeReadiness): string | null | undefined {
  const daemon = readiness.health?.terminalDaemon
  if (daemon?.state === 'live' && daemon.buildVersion) {
    return daemon.buildVersion
  }
  return daemon?.state === 'absent' ? null : undefined
}

/**
 * Every live daemon generation's slot version proven by readiness.
 * - `string[]` (possibly empty): readiness reported a complete live-generation inventory.
 * - `undefined`: older server omitted `liveGenerations`, so GC must verify live daemons on the host.
 * - `null`: daemon state or generation inventory is unknown, degraded, incomplete, or unidentifiable; skip GC.
 */
export function provenLiveDaemonVersions(
  readiness: ServeReadiness,
  remoteBaseDir?: string
): string[] | null | undefined {
  const daemon = readiness.health?.terminalDaemon
  if (!daemon || (daemon.state !== 'live' && daemon.state !== 'absent')) {
    return null
  }
  if (daemon.state === 'live' && !daemon.buildVersion) {
    return null
  }
  if (daemon.liveGenerations === undefined) {
    return undefined
  }
  if (daemon.liveGenerations === null) {
    return null
  }
  const versions = new Set<string>()
  if (daemon.state === 'live') {
    if (daemon.entryPath) {
      const owner = orcadSlotVersionFromPath(daemon.entryPath, remoteBaseDir)
      if (owner === 'unknown') {
        return null
      }
      if (owner !== 'outside') {
        versions.add(owner.version)
      }
    } else if (!daemon.buildVersion || !isContentVersionedOrcadSlotVersion(daemon.buildVersion)) {
      return null
    }
    if (daemon.buildVersion && isContentVersionedOrcadSlotVersion(daemon.buildVersion)) {
      versions.add(daemon.buildVersion)
    }
  }
  for (const generation of daemon.liveGenerations) {
    if (generation.entryPath) {
      const owner = orcadSlotVersionFromPath(generation.entryPath, remoteBaseDir)
      if (owner === 'unknown') {
        return null
      }
      if (owner !== 'outside') {
        versions.add(owner.version)
      }
    } else if (
      !generation.buildVersion ||
      !isContentVersionedOrcadSlotVersion(generation.buildVersion)
    ) {
      return null
    }
    if (generation.buildVersion && isContentVersionedOrcadSlotVersion(generation.buildVersion)) {
      versions.add(generation.buildVersion)
    }
  }
  return [...versions].sort()
}

export type ManagedOrcadPruneArgs = {
  slot: OrcadSlotOptions
  serverTarget: NodeRuntimeTarget
  activeVersion: string
  readiness: ServeReadiness
  keepStagedWithinDays?: number
}

/** True only when GC ran and left no stale version dir behind. */
export async function pruneManagedOrcadVersions(args: ManagedOrcadPruneArgs): Promise<boolean> {
  const remoteBaseDir = joinRemotePath(args.slot.host, args.slot.remoteHome, RELAY_REMOTE_DIR)
  const liveDaemonVersions = provenLiveDaemonVersions(args.readiness, remoteBaseDir)
  // Unknown, degraded, or incomplete live daemon inventory could still execute from any candidate tree; skip GC.
  if (liveDaemonVersions === null) {
    return false
  }
  const liveDaemonVersion = provenLiveDaemonVersion(args.readiness)
  if (liveDaemonVersion === undefined) {
    return false
  }
  try {
    return await gcOldOrcadVersions({
      conn: args.slot.conn,
      host: args.slot.host,
      remoteHome: args.slot.remoteHome,
      userDataDir: args.slot.userDataDir,
      currentDirAbsPath: orcadSlotDir(args.slot, args.activeVersion),
      record: await readOrcadActivationRecord(args.slot),
      liveDaemonVersion,
      ...(liveDaemonVersions !== undefined ? { liveDaemonVersions } : {}),
      // Default and compat builds share one runtime store.
      nodeRuntimePins: nodeRuntimeStorePins(args.serverTarget),
      ...(args.keepStagedWithinDays !== undefined
        ? { keepStagedWithinDays: args.keepStagedWithinDays }
        : {}),
      signal: args.slot.signal
    })
  } catch (error) {
    // Cleanup must not fail completed deploys; later connects retry.
    console.warn('[orcad-gc] Pruning old orcad versions failed:', error)
    return false
  }
}

/** GC otherwise runs only after an activation, so each deferred release left its staged slot behind (#34149). */
export async function pruneSupersededOrcadCandidates(
  slot: OrcadSlotOptions,
  serverTarget: NodeRuntimeTarget,
  candidateVersion: string
): Promise<void> {
  let readiness: ServeReadiness
  try {
    const active = (await readOrcadActivationRecord(slot)).active
    if (!active) {
      return
    }
    readiness = await probeOrcadSlotReadiness(slot, active)
  } catch (error) {
    // Without the incumbent's daemon version a staged tree may still be executing.
    console.warn('[orcad-gc] Skipped pruning staged orcad versions:', error)
    return
  }
  await pruneManagedOrcadVersions({
    slot,
    serverTarget,
    activeVersion: candidateVersion,
    readiness,
    keepStagedWithinDays: STAGED_BUILD_KEEP_DAYS
  })
}

/** Readiness of the orcad serving `version`, which names its live terminal daemon's build. */
export async function probeOrcadSlotReadiness(
  slot: OrcadSlotOptions,
  version: string
): Promise<ServeReadiness> {
  const identity = await resolveOrcadSlotIdentity(slot, version)
  return probeActiveOrcadReadiness(
    { ...slot, remoteInstallDir: identity.remoteDir },
    { buildHash: identity.buildHash, fullVersion: identity.version }
  )
}

// Desktops on different releases share hosts; without a grace period each re-uploads what the other pruned.
const STAGED_BUILD_KEEP_DAYS = 3
