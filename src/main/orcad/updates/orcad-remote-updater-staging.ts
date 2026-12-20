import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { compareAppVersions } from '../../../shared/app-lifecycle/identity/app-version'
import { errorMessage } from '../../../shared/errors/error-message'
import { ORCAD_NODE_RUNTIME_MARKER_FILENAME } from '../../../shared/remote-runtime/orcad-distribution/orcad-artifacts'
import type { OrcadTerminalCensus } from '../../../shared/remote-runtime/orcad-lifecycle/orcad-terminal-census'
import {
  ORCAD_REMOTE_DIRNAME,
  ORCAD_TARBALL_CORE_ARTIFACTS,
  orcadCandidateAwaitsCommit,
  orcadPendingActivationPath,
  parseOrcadPendingActivationIntent
} from '../../../shared/remote-runtime/serve-supervisor/orcad-supervised-update-handoff'
import { canonicalPath } from '../../filesystem/nearest-existing-realpath'
import { listLiveDaemonGenerations } from '../../daemon/launch/daemon-generation-liveness'
import { orcadInstallDirNames } from '../../managed-server/activation/orcad-activation-record'
import { readOrcadActivationRecordStrict } from '../../managed-server/activation/orcad-activation-record-store'
import type { OrcadDaemonProtocolFacts } from '../../managed-server/activation/orcad-daemon-protocol-crossing'
import type { OrcadHostTransport } from '../../managed-server/install/orcad-host-transport'
import { createLocalOrcadHostTransport } from '../../managed-server/install/orcad-local-host-transport'
import { readRemoteOrcadBuildHash } from '../../managed-server/install/orcad-remote-build-hash'
import { gcOldOrcadVersions } from '../../managed-server/install/orcad-remote-gc'
import { installOrcadBundle } from '../../managed-server/install/orcad-remote-install'
import { preflightInstalledOrcad } from '../../managed-server/install/orcad-remote-preflight'
import { ORCAD_INSTALL_MODEL } from '../../managed-server/install/remote-install-model'
import { gcRemoteNodeRuntimeStore } from '../../managed-server/install/remote-node-runtime-store-gc'
import { computeRemoteInstallDir } from '../../managed-server/install/remote-versioned-install'
import { isUnconfirmedSshCommandTermination } from '../../ssh/remote-exec/remote-exec-command'
import type { RemoteHostPlatform } from '../../ssh/remote-host/ssh-remote-platform'
import { downloadAndExtractOrcadRelease } from './orcad-release-archive'
import type { LinuxServerArch, OrcadReleaseTarget } from './orcad-release-source'
import { probeOrcadRemoteStoreWritable } from './orcad-remote-updater-eligibility'
import {
  collectStandaloneLiveDaemonSlotVersions,
  standaloneSlotVersionOwning
} from './orcad-standalone-live-daemons'
import { assertOrcadTerminalRestartSafe } from './orcad-terminal-restart-safety'

export type StagedOrcadCandidate = {
  fullVersion: string
  appVersion: string
  buildHash: string
  remoteDir: string
  daemonProtocol: OrcadDaemonProtocolFacts | null
  liveDaemonProtocols?: readonly number[] | null
}

/** Every work command must observe the cancel, including on a transport the caller built without it. */
function cancellableTransport(
  conn: OrcadHostTransport | undefined,
  signal: AbortSignal | undefined
): OrcadHostTransport {
  if (!conn) {
    return createLocalOrcadHostTransport({ signal })
  }
  return signal && conn.operationSignal !== signal
    ? (conn.withOperationSignal?.(signal) ?? conn)
    : conn
}

async function readSlotRuntimePins(
  userDataPath: string,
  versions: readonly string[],
  signal: AbortSignal | undefined
): Promise<string[]> {
  const pins = new Set<string>()
  for (const version of versions) {
    signal?.throwIfAborted()
    const slotDir = computeRemoteInstallDir(ORCAD_INSTALL_MODEL, userDataPath, version, 'posix')
    const sha = await readFile(join(slotDir, ORCAD_NODE_RUNTIME_MARKER_FILENAME), {
      encoding: 'utf8',
      signal
    }).catch(() => '')
    signal?.throwIfAborted()
    if (/^[a-f0-9]{64}$/.test(sha.trim())) {
      pins.add(sha.trim())
    }
  }
  return [...pins]
}

export type StandaloneOrcadGcResult =
  | { state: 'collected' }
  /** Nothing was removed because something live could not be tied to a slot. */
  | { state: 'blocked'; reason: string }

/** The one collector for a standalone profile's slots and runtimes, for staging and after a cutover settles. */
export async function gcStandaloneOrcadSlots(options: {
  userDataPath: string
  host: RemoteHostPlatform
  /** The serving build's root: a slot, or the base package's orcad directory. */
  installRoot: string
  /** Slots no record names yet, such as a staged candidate. */
  keepSlotDirs?: readonly string[]
  /** Cancels the collection; lock and claim release still complete. */
  signal?: AbortSignal
  conn?: OrcadHostTransport
  listDaemonGenerations?: typeof listLiveDaemonGenerations
}): Promise<StandaloneOrcadGcResult> {
  const { userDataPath, host, signal } = options
  signal?.throwIfAborted()
  const conn = cancellableTransport(options.conn, signal)
  const remoteRoot = await canonicalPath(join(userDataPath, ORCAD_REMOTE_DIRNAME))
  const listGenerations = options.listDaemonGenerations ?? listLiveDaemonGenerations
  const blocked = (reason: string): StandaloneOrcadGcResult => ({ state: 'blocked', reason })
  const liveDaemonInventory = await collectStandaloneLiveDaemonSlotVersions({
    userDataPath,
    remoteRoot,
    listGenerations,
    signal
  })
  if (liveDaemonInventory.state === 'blocked') {
    return liveDaemonInventory
  }
  const pinnedVersions = new Set<string>(liveDaemonInventory.versions)
  for (const dir of [options.installRoot, ...(options.keepSlotDirs ?? [])]) {
    signal?.throwIfAborted()
    const owner = await standaloneSlotVersionOwning(dir, remoteRoot)
    if (owner !== 'unknown' && owner !== 'outside') {
      pinnedVersions.add(owner.version)
    }
  }
  signal?.throwIfAborted()
  let record
  try {
    record = await readOrcadActivationRecordStrict({ conn, host, remoteHome: userDataPath, signal })
    signal?.throwIfAborted()
    const rawPending = await readFile(orcadPendingActivationPath(userDataPath), {
      encoding: 'utf8',
      signal
    }).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? null : Promise.reject(e)))
    signal?.throwIfAborted()
    const pending = rawPending && parseOrcadPendingActivationIntent(rawPending)?.candidateVersion
    if (pending) {
      pinnedVersions.add(pending)
    }
  } catch (error) {
    if (isUnconfirmedSshCommandTermination(error)) {
      throw error
    }
    signal?.throwIfAborted()
    return blocked(errorMessage(error))
  }
  for (const version of [record.active, record.previous]) {
    if (version) {
      pinnedVersions.add(version)
    }
  }
  const extraPinnedVersions = [...pinnedVersions]
  const nodeRuntimePins = await readSlotRuntimePins(userDataPath, extraPinnedVersions, signal)
  let claimBlockedReason: string | null = null
  await gcOldOrcadVersions({
    conn,
    host,
    remoteHome: userDataPath,
    userDataDir: userDataPath,
    currentDirAbsPath: options.installRoot,
    record,
    liveDaemonVersions: liveDaemonInventory.versions,
    extraPinnedVersions,
    nodeRuntimePins,
    resolveLiveDaemonDirNames: async () => {
      const rechecked = await collectStandaloneLiveDaemonSlotVersions({
        userDataPath,
        remoteRoot,
        listGenerations,
        signal
      })
      if (rechecked.state === 'blocked') {
        claimBlockedReason = rechecked.reason
        return null
      }
      return orcadInstallDirNames(rechecked.versions)
    },
    removeIncomplete: true,
    signal
  })
  if (claimBlockedReason) {
    return blocked(claimBlockedReason)
  }
  // With no slot left to name a runtime, the store still sweeps what nothing references.
  if (nodeRuntimePins.length === 0) {
    await gcRemoteNodeRuntimeStore(conn, host, userDataPath, { currentPins: [], signal })
  }
  signal?.throwIfAborted()
  return { state: 'collected' }
}

export async function stageAndPreflightOrcadRelease(options: {
  userDataPath: string
  installRoot: string
  arch: LinuxServerArch
  host: RemoteHostPlatform
  release: OrcadReleaseTarget
  /** Cancels download, install, preflight and cleanup work; owned locks are still released. */
  signal?: AbortSignal
  downloadRelease?: typeof downloadAndExtractOrcadRelease
  conn?: OrcadHostTransport
  installBundle?: typeof installOrcadBundle
  preflight?: typeof preflightInstalledOrcad
  readBuildHash?: typeof readRemoteOrcadBuildHash
  collectTerminalCensus?: () => Promise<OrcadTerminalCensus>
  gcUnpinnedSlots?: typeof gcStandaloneOrcadSlots
  onPercent: (percent: number) => void
}): Promise<StagedOrcadCandidate> {
  const { signal } = options
  if (!(await probeOrcadRemoteStoreWritable(options.userDataPath, signal))) {
    throw new Error('Update storage directory is not writable.')
  }
  const serverTarget = options.arch === 'arm64' ? 'linux-arm64-glibc' : 'linux-x64-glibc'
  const downloadRelease = options.downloadRelease ?? downloadAndExtractOrcadRelease
  const installBundle = options.installBundle ?? installOrcadBundle
  const preflightSlot = options.preflight ?? preflightInstalledOrcad
  const readBuildHash = options.readBuildHash ?? readRemoteOrcadBuildHash
  const gcSlots = options.gcUnpinnedSlots ?? gcStandaloneOrcadSlots
  const conn = cancellableTransport(options.conn, signal)
  let stagingDir: string | null = null
  let installedSlotDir: string | null = null

  try {
    const extracted = await downloadRelease({
      userDataPath: options.userDataPath,
      release: options.release,
      signal,
      onProgress: (percent) => options.onPercent(Math.min(90, percent))
    })
    stagingDir = extracted.stagingDir
    if (compareAppVersions(extracted.appVersion, options.release.version) !== 0) {
      throw new Error(
        `Downloaded archive version (${extracted.appVersion}) does not match requested release (${options.release.version}).`
      )
    }
    if (extracted.runtime !== 'node') {
      throw new Error(
        `Update ${options.release.version} cannot be applied automatically because that release uses an unsupported server runtime. Update this server manually.`
      )
    }
    options.onPercent(92)
    const remoteDir = computeRemoteInstallDir(
      ORCAD_INSTALL_MODEL,
      options.userDataPath,
      extracted.fullVersion,
      'posix'
    )
    installedSlotDir = remoteDir
    await installBundle(
      {
        conn,
        host: options.host,
        localOrcadDir: extracted.orcadDir,
        target: serverTarget,
        nodeRuntimeArchive: () => Promise.reject(new Error('Bundled Node runtime required.')),
        bundledNodeExecutablePath: extracted.bundledNodeExecutablePath,
        expectedNodeSha256: extracted.nodeSha256,
        expectedNodeVersion: extracted.nodeVersion,
        requiredArtifacts: ORCAD_TARBALL_CORE_ARTIFACTS,
        skipExecutableChmod: true,
        signal
      },
      extracted.fullVersion,
      remoteDir
    )
    options.onPercent(96)
    const preflight = await preflightSlot({
      conn,
      host: options.host,
      remoteInstallDir: remoteDir,
      probeDaemonsUnder: options.userDataPath,
      fullVersion: extracted.fullVersion,
      expectedRuntimeIdentity: { runtime: 'node', runtimeVersion: extracted.nodeVersion },
      recordStartupQualification: true,
      signal
    })
    // Refused here, while the incumbent still serves: this build would not wait for the cutover's commit.
    if (!orcadCandidateAwaitsCommit(preflight.candidateCommit)) {
      throw new Error(
        `Update ${options.release.version} cannot be applied automatically because that release does not support supervised updates. Update this server manually.`
      )
    }
    const candidateDaemonProtocol = preflight.daemonProtocol ?? null
    await assertOrcadTerminalRestartSafe({
      targetVersion: options.release.version,
      candidateDaemonProtocol,
      hostDaemonProtocols: preflight.liveDaemonProtocols,
      collectTerminalCensus: options.collectTerminalCensus,
      // Staging only downloads/preflights; install enforces native chats under closed restart admission.
      skipChatCheck: true,
      signal
    })
    const buildHash = await readBuildHash({ conn, host: options.host, signal }, remoteDir)
    signal?.throwIfAborted()
    return {
      fullVersion: extracted.fullVersion,
      appVersion: extracted.appVersion,
      buildHash,
      remoteDir,
      daemonProtocol: candidateDaemonProtocol,
      liveDaemonProtocols: preflight.liveDaemonProtocols
    }
  } catch (error) {
    if (installedSlotDir) {
      // The refused slot is unpinned here; a cancelled pass does nothing and a later one collects it.
      await gcSlots({
        userDataPath: options.userDataPath,
        host: options.host,
        installRoot: options.installRoot,
        conn,
        signal
      }).catch(() => undefined)
    }
    throw error
  } finally {
    if (stagingDir) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
}
