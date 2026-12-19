/** A slot this connect uploaded whose candidate then failed its start check is deleted, so the next connect re-uploads it instead of relaunching the same broken bytes. */
import { readOrcadActivationRecord } from '../../managed-server/activation/orcad-activation-record-store'
import { orcadGcPinnedDirNames } from '../../managed-server/activation/orcad-activation-record'
import {
  probeOrcadSlotReadiness,
  provenLiveDaemonVersion,
  provenLiveDaemonVersions
} from '../../managed-server/lifecycle/orcad-managed-version-gc'
import { probeRemoteLiveDaemonDirNames } from '../../managed-server/install/orcad-remote-live-daemons'
import { RELAY_REMOTE_DIR } from '../../managed-server/install/remote-install-root'
import { joinRemotePath } from '../../ssh/remote-host/ssh-remote-platform'
import { withOrcadActivationLock } from '../../managed-server/activation/orcad-activation-lock'
import { removeRemoteInstallVersionDir } from '../../managed-server/install/remote-install-gc'
import {
  ORCAD_INSTALL_MODEL,
  remoteInstallDirName
} from '../../managed-server/install/remote-install-model'
import { readOrcadGcTransactionPins } from '../../managed-server/activation/orcad-gc-transaction-pins'
import {
  orcadSlotDir,
  type OrcadSlotOptions
} from '../../managed-server/activation/orcad-recovery-slot'
import type { OrcadDeployResult } from '../../managed-server/install/orcad-remote-deploy'
import { isWslOrcadSlotInUse } from './wsl-orcad-slot-process-probe'

export async function removeFailedFreshWslOrcadInstall(
  slot: OrcadSlotOptions,
  deployed: OrcadDeployResult
): Promise<void> {
  if (
    deployed.outcome !== 'installed-not-activated' ||
    !deployed.startCheckFailed ||
    !deployed.freshlyInstalled
  ) {
    return
  }
  const version = deployed.fullVersion
  try {
    // Under the activation fence, so no activator can preflight or launch this slot meanwhile.
    const outcome = await withOrcadActivationLock(
      slot,
      async () => {
        if (!(await mayRemove(slot, version))) {
          return 'pinned'
        }
        const removed = await removeRemoteInstallVersionDir(
          slot.conn,
          ORCAD_INSTALL_MODEL,
          orcadSlotDir(slot, version),
          slot.host,
          { isDirLive: (dir) => isWslOrcadSlotInUse(slot, dir) }
        )
        return removed ? 'removed' : 'in-use'
      },
      () => 'fenced'
    )
    console.warn(
      outcome === 'removed'
        ? `[wsl-orcad] Removed orcad ${version}, which failed its start check after install.`
        : `[wsl-orcad] Kept failed orcad ${version} (${outcome}): it may still be in use.`
    )
  } catch (error) {
    // The connect already failed; a cleanup error must not replace its reason.
    console.warn(`[wsl-orcad] Could not remove failed orcad ${version}:`, error)
  }
}

/** The GC's pins: active, rollback target, every live daemon generation and any journaled slot. */
async function mayRemove(slot: OrcadSlotOptions, version: string): Promise<boolean> {
  const dirName = remoteInstallDirName(ORCAD_INSTALL_MODEL, version)
  const record = await readOrcadActivationRecord(slot)
  const remoteBaseDir = joinRemotePath(slot.host, slot.remoteHome, RELAY_REMOTE_DIR)
  let liveDaemonPins: readonly (string | null)[] = []
  if (record.active) {
    const readiness = await probeOrcadSlotReadiness(slot, record.active)
    const liveDaemonVersion = provenLiveDaemonVersion(readiness)
    const liveDaemonVersions = provenLiveDaemonVersions(readiness, remoteBaseDir)
    if (liveDaemonVersion === undefined || liveDaemonVersions === null) {
      return false
    }
    liveDaemonPins = [liveDaemonVersion, ...(liveDaemonVersions ?? [])]
  }
  if (orcadGcPinnedDirNames(record, liveDaemonPins).includes(dirName)) {
    return false
  }
  const remoteLiveDirs = await probeRemoteLiveDaemonDirNames({
    conn: slot.conn,
    host: slot.host,
    remoteHome: slot.remoteHome,
    userDataDir: slot.userDataDir,
    signal: slot.signal
  })
  if (!remoteLiveDirs || remoteLiveDirs.includes(dirName)) {
    return false
  }
  const transaction = await readOrcadGcTransactionPins(slot, { callerHoldsFence: true })
  return transaction.state === 'pinned' && !transaction.dirNames.includes(dirName)
}
