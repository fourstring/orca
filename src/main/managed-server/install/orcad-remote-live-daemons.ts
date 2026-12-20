/** Remote live-daemon generation inventory so managed GC pins every executing bundle and skips on incomplete evidence. */
import { createHash } from 'node:crypto'
import { parseDaemonPidFile } from '../../daemon/endpoint/identity/daemon-pid-file-parse'
import { SHORT_DAEMON_SOCKET_DIR_PREFIX } from '../../daemon/endpoint/publication/daemon-socket-endpoint-path'
import {
  execCommand,
  isUnconfirmedSshCommandTermination
} from '../../ssh/remote-exec/remote-exec-command'
import {
  isWindowsRemoteHost,
  joinRemotePath,
  type RemoteHostPlatform
} from '../../ssh/remote-host/ssh-remote-platform'
import {
  isContentVersionedOrcadSlotVersion,
  orcadInstallDirNames,
  orcadSlotVersionFromPath
} from '../activation/orcad-activation-record'
import {
  ORCAD_DAEMON_INVENTORY_DONE,
  ORCAD_DAEMON_INVENTORY_INCOMPLETE
} from '../host-state/orcad-windows-host-daemon-ops'
import { quotePosixShell } from '../../../shared/shell/launch/shell-argument-quoting'
import type { OrcadHostTransport } from './orcad-host-transport'
import {
  posixProcessAliveShellFunction,
  posixProcessArgsShellFunction
} from './orcad-remote-host-support'
import { orcadWindowsHomeOpCommand } from './orcad-remote-windows-node'
import { ORCAD_INSTALL_MODEL, remoteInstallVersionDirRegex } from './remote-install-model'
import { RELAY_REMOTE_DIR } from './remote-install-root'

const LIVE_RECORD_PREFIX = 'LIVE_RECORD '
const LIVE_ARGV_PREFIX = 'LIVE_ARGV '

function posixShortSocketDirExpression(runtimeDir: string): string {
  const hash = createHash('sha256').update(runtimeDir).digest('hex').slice(0, 12)
  return `"${SHORT_DAEMON_SOCKET_DIR_PREFIX}$(id -u)/${hash}"`
}

function posixInspectDaemonDirSnippet(runtimeDir: string): string {
  const quotedDir = quotePosixShell(runtimeDir)
  const shortDirExpr = posixShortSocketDirExpression(runtimeDir)
  return [
    `orcad_ddir=${quotedDir}; orcad_sdir=${shortDirExpr};`,
    `if [ -e "$orcad_ddir" ] && { [ ! -d "$orcad_ddir" ] || [ ! -r "$orcad_ddir" ] || [ ! -x "$orcad_ddir" ]; }; then echo ${ORCAD_DAEMON_INVENTORY_INCOMPLETE}; exit 0; fi;`,
    `if [ -e "$orcad_sdir" ] && { [ ! -d "$orcad_sdir" ] || [ ! -r "$orcad_sdir" ] || [ ! -x "$orcad_sdir" ]; }; then echo ${ORCAD_DAEMON_INVENTORY_INCOMPLETE}; exit 0; fi;`,
    'orcad_seen=" ";',
    'for orcad_f in "$orcad_ddir"/daemon-v*.pid "$orcad_ddir"/daemon-v*.pid.hold-* "$orcad_ddir"/daemon-v*.token "$orcad_ddir"/daemon-v*.sock "$orcad_sdir"/daemon-v*.sock; do',
    '[ -e "$orcad_f" ] || continue;',
    'orcad_bn=${orcad_f##*/}; orcad_rest=${orcad_bn#daemon-v}; orcad_gen=${orcad_rest%%.*};',
    'case "$orcad_gen" in "" | *[!0-9]*) continue;; esac;',
    'case "$orcad_seen" in *" $orcad_gen "*) continue;; esac;',
    'orcad_seen="$orcad_seen$orcad_gen ";',
    'orcad_pf="$orcad_ddir/daemon-v${orcad_gen}.pid";',
    // Any token, socket, or repairing PID hold without a verified .pid record is incomplete inventory.
    `if [ ! -e "$orcad_pf" ]; then echo ${ORCAD_DAEMON_INVENTORY_INCOMPLETE}; exit 0; fi;`,
    `if [ ! -f "$orcad_pf" ] || [ ! -r "$orcad_pf" ]; then echo ${ORCAD_DAEMON_INVENTORY_INCOMPLETE}; exit 0; fi;`,
    `orcad_raw=$(tr '\\n\\r' '  ' < "$orcad_pf" 2>/dev/null) || { echo ${ORCAD_DAEMON_INVENTORY_INCOMPLETE}; exit 0; };`,
    'orcad_dp=$(printf "%s\\n" "$orcad_raw" | sed -n \'s/.*"pid"[[:space:]]*:[[:space:]]*\\([1-9][0-9]*\\).*/\\1/p\' | head -n 1);',
    'if [ -z "$orcad_dp" ]; then',
    'orcad_trim=$(printf "%s" "$orcad_raw" | tr -d " \\t");',
    `case "$orcad_trim" in "" | *[!0-9]*) echo ${ORCAD_DAEMON_INVENTORY_INCOMPLETE}; exit 0;; *) orcad_dp="$orcad_trim";; esac;`,
    'fi;',
    'if orcad_alive "$orcad_dp"; then',
    `printf '${LIVE_RECORD_PREFIX}%s\\n' "$orcad_raw";`,
    `if orcad_da=$(orcad_args "$orcad_dp" 2>/dev/null); then printf '${LIVE_ARGV_PREFIX}%s\\n' "$(printf '%s' "$orcad_da" | tr '\\n\\r' '  ')"; fi;`,
    'fi;',
    'done;'
  ].join(' ')
}

/** POSIX shell probe covering primary + relay daemon runtime dirs and relocated socket dirs. */
export function orcadRemoteLiveDaemonInventoryCommand(
  host: RemoteHostPlatform,
  userDataDir: string
): string {
  const primaryDir = joinRemotePath(host, userDataDir, 'daemon')
  const relayDir = joinRemotePath(host, userDataDir, 'daemon', 'relay')
  return [
    posixProcessAliveShellFunction({ refuseUnverifiable: true }),
    posixProcessArgsShellFunction(),
    posixInspectDaemonDirSnippet(primaryDir),
    posixInspectDaemonDirSnippet(relayDir),
    `echo ${ORCAD_DAEMON_INVENTORY_DONE}`
  ].join(' ')
}

function slotVersionFromArgv(argv: string): string | null {
  const normalized = argv.replaceAll('\\', '/')
  const marker = `/${RELAY_REMOTE_DIR}/`
  const versionRegex = remoteInstallVersionDirRegex(ORCAD_INSTALL_MODEL)
  let searchFrom = 0
  while (searchFrom < normalized.length) {
    const idx = normalized.indexOf(marker, searchFrom)
    if (idx === -1) {
      return null
    }
    const rest = normalized.slice(idx + marker.length)
    const dirSegment = rest.split(/[/?\s'"]/u)[0] ?? ''
    const version = versionRegex.exec(dirSegment)?.[1]
    if (version) {
      return version
    }
    searchFrom = idx + marker.length
  }
  return null
}

/** Parse remote live-daemon inventory into pinned version dir names; null means incomplete/unverifiable and skips GC. */
export function parseRemoteLiveDaemonInventory(
  output: string,
  remoteBaseDir: string
): string[] | null {
  const lines = output
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (
    !lines.includes(ORCAD_DAEMON_INVENTORY_DONE) ||
    lines.includes(ORCAD_DAEMON_INVENTORY_INCOMPLETE) ||
    lines.includes('UNKNOWN')
  ) {
    return null
  }
  const pinnedVersions = new Set<string>()
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line.startsWith(LIVE_RECORD_PREFIX)) {
      continue
    }
    const rawRecord = line.slice(LIVE_RECORD_PREFIX.length)
    const nextLine = lines[index + 1]
    const argv = nextLine?.startsWith(LIVE_ARGV_PREFIX)
      ? nextLine.slice(LIVE_ARGV_PREFIX.length)
      : null
    if (argv !== null) {
      index += 1
    }
    const parsed = parseDaemonPidFile(rawRecord)
    if (!parsed) {
      return null
    }
    let identified = false
    let outside = false
    if (parsed.entryPath) {
      const owner = orcadSlotVersionFromPath(parsed.entryPath, remoteBaseDir)
      if (owner === 'unknown') {
        return null
      }
      if (owner === 'outside') {
        outside = true
      } else {
        pinnedVersions.add(owner.version)
        identified = true
      }
    }
    if (!identified && !outside && argv) {
      const argvVersion = slotVersionFromArgv(argv)
      if (argvVersion) {
        pinnedVersions.add(argvVersion)
        identified = true
      }
    }
    // Never let a version-only record (especially a plain app version) suppress argv fallback or
    // pass without a resolved slot path; only add a content-versioned pin alongside a proven path.
    if (identified && parsed.appVersion && isContentVersionedOrcadSlotVersion(parsed.appVersion)) {
      pinnedVersions.add(parsed.appVersion)
    }
    if (!identified && !outside) {
      return null
    }
  }
  return orcadInstallDirNames([...pinnedVersions])
}

/** Returns pinned `orcad-<version>` dir names for every live daemon generation, or null if inventory is incomplete. */
export async function probeRemoteLiveDaemonDirNames(options: {
  conn: OrcadHostTransport
  host: RemoteHostPlatform
  remoteHome: string
  userDataDir: string
  signal?: AbortSignal
}): Promise<readonly string[] | null> {
  const remoteBaseDir = joinRemotePath(options.host, options.remoteHome, RELAY_REMOTE_DIR)
  const command = isWindowsRemoteHost(options.host)
    ? orcadWindowsHomeOpCommand(options.host, options.remoteHome, 'live-daemon-generations', [
        options.userDataDir
      ])
    : orcadRemoteLiveDaemonInventoryCommand(options.host, options.userDataDir)
  try {
    const output = await execCommand(options.conn, command, {
      wrapCommand: !isWindowsRemoteHost(options.host),
      signal: options.signal
    })
    return parseRemoteLiveDaemonInventory(output, remoteBaseDir)
  } catch (error) {
    if (isUnconfirmedSshCommandTermination(error)) {
      throw error
    }
    return null
  }
}
