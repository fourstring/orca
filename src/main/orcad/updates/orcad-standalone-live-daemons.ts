import { isAbsolute, relative, sep } from 'node:path'
import {
  daemonRuntimeDirFor,
  relayRuntimeDirFor
} from '../../daemon/endpoint/publication/daemon-runtime-dir'
import type { listLiveDaemonGenerations } from '../../daemon/launch/daemon-generation-liveness'
import { canonicalPath } from '../../filesystem/nearest-existing-realpath'
import {
  ORCAD_INSTALL_MODEL,
  remoteInstallVersionDirRegex
} from '../../managed-server/install/remote-install-model'

export type StandaloneSlotOwner = { version: string } | 'unknown' | 'outside'

/** The slot a path lives in; `unknown` is under the slot store but in no slot, `outside` is elsewhere. */
export async function standaloneSlotVersionOwning(
  path: string,
  remoteRoot: string
): Promise<StandaloneSlotOwner> {
  const below = relative(remoteRoot, await canonicalPath(path))
  if (below === '' || below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below)) {
    return below === '' ? 'unknown' : 'outside'
  }
  const version = remoteInstallVersionDirRegex(ORCAD_INSTALL_MODEL).exec(below.split(sep)[0])?.[1]
  return version ? { version } : 'unknown'
}

export type StandaloneLiveDaemonInventory =
  | { state: 'ok'; versions: string[] }
  | { state: 'blocked'; reason: string }

/** Enumerate both primary and dedicated `daemon/relay` roots; any unreadable/unidentified generation fails closed. */
export async function collectStandaloneLiveDaemonSlotVersions(options: {
  userDataPath: string
  remoteRoot: string
  listGenerations: typeof listLiveDaemonGenerations
  signal?: AbortSignal
}): Promise<StandaloneLiveDaemonInventory> {
  const { userDataPath, remoteRoot, listGenerations, signal } = options
  const primaryDir = daemonRuntimeDirFor(userDataPath)
  const roots: readonly [string, string][] = [
    [primaryDir, 'a terminal daemon generation'],
    [relayRuntimeDirFor(primaryDir), 'a provider relay daemon generation']
  ]
  const versions = new Set<string>()
  for (const [runtimeDir, label] of roots) {
    signal?.throwIfAborted()
    const generations = await listGenerations(runtimeDir, signal)
    if (!generations) {
      return { state: 'blocked', reason: `${label} could not be identified or proven stopped` }
    }
    for (const generation of generations) {
      signal?.throwIfAborted()
      // A daemon keeps running the bundle it started from, long after that slot stops being active or previous.
      const owner = generation.entryPath
        ? await standaloneSlotVersionOwning(generation.entryPath, remoteRoot)
        : 'unknown'
      if (owner === 'unknown') {
        return {
          state: 'blocked',
          reason: `live terminal daemon v${generation.protocolVersion} runs from an unidentified bundle`
        }
      }
      if (owner !== 'outside') {
        versions.add(owner.version)
      }
    }
  }
  return { state: 'ok', versions: [...versions].sort() }
}
