// GC only orcad-owned slots; pin active, rollback, live-daemon and journal versions, skipping collection when recovery state is unreadable.
import type { OrcadHostTransport } from './orcad-host-transport'
import {
  execCommand,
  isUnconfirmedSshCommandTermination
} from '../../ssh/remote-exec/remote-exec-command'
import { ORCAD_INSTALL_MODEL } from './remote-install-model'
import { gcOldRemoteInstallVersions } from './remote-install-gc'
import {
  orcadGcPinnedDirNames,
  orcadInstallDirNames,
  type OrcadActivationRecord
} from '../activation/orcad-activation-record'
import {
  ORCAD_NEVER_LAUNCHED,
  orcadLivenessAnswerBlocksGc,
  orcadLivenessProbeCommand
} from './orcad-remote-launch'
import { gcRemoteNodeRuntimeStore } from './remote-node-runtime-store-gc'
import { readOrcadGcTransactionPins } from '../activation/orcad-gc-transaction-pins'
import {
  isWindowsRemoteHost,
  joinRemotePath,
  remoteBasename,
  type RemoteHostPlatform
} from '../../ssh/remote-host/ssh-remote-platform'
import { RELAY_REMOTE_DIR } from './remote-install-root'
import { orcadWindowsHomeOpCommand } from './orcad-remote-windows-node'
import { quotePosixShell } from '../../../shared/shell/launch/shell-argument-quoting'
import { ORCAD_INSTALL_COMPLETE_FILENAME } from '../../../shared/remote-runtime/orcad-distribution/orcad-artifacts'
import { ORCAD_WINDOWS_LIVENESS_MANY_MARKER } from '../host-state/orcad-windows-host-script'
import { probeRemoteLiveDaemonDirNames } from './orcad-remote-live-daemons'

type OrcadGcOptions = {
  conn: OrcadHostTransport
  host: RemoteHostPlatform
  remoteHome: string
  /** Served data root; when provided, GC verifies live daemon generations before deleting unpinned slots. */
  userDataDir?: string
  /** Optional local two-root live-daemon verifier (standalone Linux); defaults to remote host probe when `userDataDir` is set. */
  resolveLiveDaemonDirNames?: () => Promise<readonly string[] | null>
  currentDirAbsPath: string
  record: OrcadActivationRecord
  /** Legacy single live daemon version pin; prefer `liveDaemonVersions`. */
  liveDaemonVersion?: string | null
  /** Every live daemon generation's version to pin; `null` means incomplete inventory and skips GC. */
  liveDaemonVersions?: readonly string[] | null
  /** Further versions something still executes from, such as older daemon generations. */
  extraPinnedVersions?: readonly string[]
  /** Also collect unpinned, idle partial slots whose install lock is open. */
  removeIncomplete?: boolean
  /** Current executable hashes both pin runtimes and authorize runtime-store GC. */
  nodeRuntimePins?: readonly string[]
  /** Keep complete builds staged this recently; another desktop's deferred update may still want its own. */
  keepStagedWithinDays?: number
  signal?: AbortSignal
}

/** True when no stale version dir was left behind (skipped, kept or unlistable ones make it false). */
export async function gcOldOrcadVersions(options: OrcadGcOptions): Promise<boolean> {
  if (options.liveDaemonVersions === null) {
    console.warn(
      '[orcad-gc] Live terminal daemon inventory is incomplete or unverifiable; skipping GC.'
    )
    return false
  }
  const keepDays = options.keepStagedWithinDays
  if (keepDays !== undefined && isWindowsRemoteHost(options.host)) {
    // The Windows host script cannot date staged builds, so keep them all.
    return false
  }
  const transaction = await readOrcadGcTransactionPins(options)
  if (transaction.state === 'keep-all') {
    console.warn('[orcad-gc] An activation transaction is unreadable or unjournaled; skipping GC.')
    return false
  }
  const liveDaemonPins = [options.liveDaemonVersion, ...(options.liveDaemonVersions ?? [])]
  let keptRecent = false
  let inventoryIncomplete = false
  const resolveLiveDaemons =
    options.resolveLiveDaemonDirNames ??
    (options.userDataDir !== undefined
      ? () =>
          probeRemoteLiveDaemonDirNames({
            conn: options.conn,
            host: options.host,
            remoteHome: options.remoteHome,
            userDataDir: options.userDataDir!,
            signal: options.signal
          })
      : undefined)
  const needsExtraPinResolver =
    resolveLiveDaemons !== undefined || isWindowsRemoteHost(options.host) || keepDays !== undefined
  const versionsClean = await gcOldRemoteInstallVersions(
    options.conn,
    ORCAD_INSTALL_MODEL,
    options.remoteHome,
    options.currentDirAbsPath,
    options.host,
    {
      pinnedDirNames: [
        ...orcadGcPinnedDirNames(options.record, liveDaemonPins),
        ...orcadInstallDirNames(options.extraPinnedVersions ?? []),
        ...transaction.dirNames
      ],
      ...(needsExtraPinResolver
        ? {
            resolveExtraPinnedDirNames: async (candidates) => {
              const extra = new Set<string>()
              if (resolveLiveDaemons) {
                const liveDaemons = await resolveLiveDaemons()
                if (!liveDaemons) {
                  inventoryIncomplete = true
                  return null
                }
                for (const name of liveDaemons) {
                  extra.add(name)
                }
              }
              // Screen Windows candidates together, then recheck dead candidates individually under the GC claim.
              if (isWindowsRemoteHost(options.host)) {
                const windowsLive = await windowsLiveCandidates(options, candidates)
                if (!windowsLive) {
                  inventoryIncomplete = true
                  return null
                }
                for (const name of windowsLive) {
                  extra.add(name)
                }
              } else if (keepDays !== undefined) {
                const recent = await recentlyStagedCandidates(options, candidates, keepDays)
                keptRecent = recent === null || recent.length > 0
                if (!recent) {
                  inventoryIncomplete = true
                  return null
                }
                for (const name of recent) {
                  extra.add(name)
                }
              }
              return [...extra]
            }
          }
        : {}),
      isDirLive: async (dir) => {
        if (await isOrcadInstallDirLive(options, dir)) {
          return true
        }
        if (!resolveLiveDaemons) {
          return false
        }
        // Recheck live daemon generations under the GC claim so no newly started or incomplete daemon loses its slot.
        const liveDaemons = await resolveLiveDaemons()
        if (!liveDaemons) {
          inventoryIncomplete = true
          return true
        }
        return liveDaemons.includes(remoteBasename(dir, options.host))
      },
      ...(options.removeIncomplete ? { removeIncomplete: true } : {}),
      signal: options.signal
    }
  )
  if (inventoryIncomplete) {
    return false
  }
  // Remove slots before runtimes so their references are released first.
  if (options.nodeRuntimePins?.length) {
    await gcRemoteNodeRuntimeStore(options.conn, options.host, options.remoteHome, {
      currentPins: options.nodeRuntimePins,
      signal: options.signal
    })
  }
  // A recent build kept now still needs pruning once it ages.
  return versionsClean && !keptRecent
}

/** True unless the slot's orcad is proven not running from `dir`. */
export async function isOrcadInstallDirLive(
  options: Pick<OrcadGcOptions, 'conn' | 'host' | 'signal'>,
  dir: string
): Promise<boolean> {
  try {
    const probe = await execCommand(options.conn, orcadLivenessProbeCommand(options.host, dir), {
      wrapCommand: options.host.commandDialect !== 'powershell',
      signal: options.signal
    })
    return orcadLivenessAnswerBlocksGc(probe)
  } catch (error) {
    if (isUnconfirmedSshCommandTermination(error)) {
      throw error
    }
    // Failed probes cannot prove the tree is idle.
    return true
  }
}

/** Null means unknown host state and keeps every candidate; otherwise pin anything not proven dead. */
async function windowsLiveCandidates(
  options: OrcadGcOptions,
  candidates: readonly string[]
): Promise<readonly string[] | null> {
  const dirs = candidates.map((name) =>
    joinRemotePath(options.host, options.remoteHome, RELAY_REMOTE_DIR, name)
  )
  let output: string
  try {
    output = await execCommand(
      options.conn,
      orcadWindowsHomeOpCommand(options.host, options.remoteHome, 'liveness-many', dirs),
      { wrapCommand: false, signal: options.signal }
    )
  } catch (error) {
    if (isUnconfirmedSshCommandTermination(error)) {
      throw error
    }
    return null
  }
  const line = output
    .split(/\r?\n/u)
    .map((candidate) => candidate.trim())
    .find((candidate) => candidate.startsWith(`${ORCAD_WINDOWS_LIVENESS_MANY_MARKER} `))
  const states = line?.slice(ORCAD_WINDOWS_LIVENESS_MANY_MARKER.length + 1).split(',') ?? []
  if (states.length !== candidates.length) {
    return null
  }
  return candidates.filter(
    (_name, index) => states[index] !== 'DEAD' && states[index] !== ORCAD_NEVER_LAUNCHED
  )
}

/** Null on any failure or unanswerable date, which keeps every candidate. */
async function recentlyStagedCandidates(
  options: OrcadGcOptions,
  candidates: readonly string[],
  days: number
): Promise<readonly string[] | null> {
  if (!Number.isInteger(days) || days < 1) {
    return null
  }
  const checks = candidates.map((name) => {
    const marker = quotePosixShell(
      joinRemotePath(
        options.host,
        options.remoteHome,
        RELAY_REMOTE_DIR,
        name,
        ORCAD_INSTALL_COMPLETE_FILENAME
      )
    )
    // A find without -mtime must read as unknown, not as an old build.
    return (
      `if [ ! -e ${marker} ]; then :; elif recent=$(find ${marker} -mtime -${days} 2>/dev/null); then ` +
      `if [ -n "$recent" ]; then echo RECENT ${quotePosixShell(name)}; fi; else echo ERR; fi;`
    )
  })
  try {
    const output = await execCommand(options.conn, `${checks.join(' ')} echo ${RECENT_DONE}`, {
      signal: options.signal
    })
    const lines = output.split('\n').map((line) => line.trim())
    if (!lines.includes(RECENT_DONE) || lines.includes('ERR')) {
      return null
    }
    return candidates.filter((name) => lines.includes(`RECENT ${name}`))
  } catch (error) {
    if (isUnconfirmedSshCommandTermination(error)) {
      throw error
    }
    return null
  }
}

const RECENT_DONE = 'ORCAD_RECENT_STAGED_DONE'
