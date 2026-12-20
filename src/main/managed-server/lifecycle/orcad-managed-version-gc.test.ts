import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as ExecCommandModule from '../../ssh/remote-exec/remote-exec-command'
import type { OrcadHostTransport } from '../install/orcad-host-transport'

const remote = vi.hoisted((): { exec: ((command: string) => string) | null } => ({ exec: null }))
vi.mock('../../ssh/remote-exec/remote-exec-command', async (importOriginal) => ({
  ...(await importOriginal<typeof ExecCommandModule>()),
  execCommand: async (_conn: unknown, command: string) => {
    if (!remote.exec) {
      throw new Error('no remote host scripted')
    }
    return remote.exec(String(command))
  }
}))

import type { ServeReadiness } from '../../server/serve-readiness'
import { getRemoteHostPlatform } from '../../ssh/remote-host/ssh-remote-platform'
import {
  emptyOrcadActivationRecord,
  orcadGcPinnedDirNames,
  orcadSlotVersionFromPath,
  withActivatedVersion
} from '../activation/orcad-activation-record'
import {
  ORCAD_DAEMON_INVENTORY_DONE,
  ORCAD_DAEMON_INVENTORY_INCOMPLETE
} from '../host-state/orcad-windows-host-daemon-ops'
import {
  ORCAD_RECORD_ABSENT_MARKER,
  ORCAD_RECORD_PRESENT_MARKER,
  ORCAD_WINDOWS_HOST_SCRIPT
} from '../host-state/orcad-windows-host-script'
import {
  orcadRemoteLiveDaemonInventoryCommand,
  parseRemoteLiveDaemonInventory
} from '../install/orcad-remote-live-daemons'
import { provenLiveDaemonVersions, pruneManagedOrcadVersions } from './orcad-managed-version-gc'

const VERSION_OLD0 = '0.0.9+000000000000'
const VERSION_A_V68 = '0.1.0+aa6800000000'
const VERSION_B_V75 = '0.2.0+bb7500000000'
const VERSION_C2_V75 = '0.3.0+cc7500000000'

const REMOTE_HOME = '/home/u'
const USER_DATA_DIR = '/home/u/.orca'
const REMOTE_BASE = `${REMOTE_HOME}/.orca-remote`

afterEach(() => {
  remote.exec = null
})

function threeHopRecord() {
  // Simulate A -> B -> C2 so A is no longer active or previous.
  const afterA = withActivatedVersion(
    emptyOrcadActivationRecord(),
    VERSION_A_V68,
    null,
    new Date('2026-12-01T00:00:00.000Z')
  )
  const afterB = withActivatedVersion(
    afterA,
    VERSION_B_V75,
    null,
    new Date('2026-12-02T00:00:00.000Z')
  )
  return withActivatedVersion(afterB, VERSION_C2_V75, null, new Date('2026-12-03T00:00:00.000Z'))
}

function readinessWithGenerations(
  liveGenerations: NonNullable<ServeReadiness['health']>['terminalDaemon']['liveGenerations']
): ServeReadiness {
  return {
    runtimeId: 'rt-c2',
    boundEndpoint: 'ws://127.0.0.1:6768',
    advertisedEndpoint: null,
    managedWslCliReconciliation: 'settled',
    pairing: { available: false, reason: 'disabled_by_operator', guidance: 'n/a' },
    health: {
      buildHash: 'deadbeef01234567',
      buildVersion: VERSION_C2_V75,
      nodeVersion: '24.22.3',
      nodeAbi: '137',
      platform: 'linux',
      arch: 'x64',
      pid: 300,
      terminalDaemon: {
        state: 'live',
        ownsFreshSessions: true,
        pid: 200,
        buildVersion: VERSION_B_V75,
        entryPath: `${REMOTE_BASE}/orcad-${VERSION_B_V75}/bin/orca-terminal-host`,
        protocolVersion: 75,
        cgroupUnit: null,
        ...(liveGenerations === undefined ? {} : { liveGenerations }),
        selfTest: { ok: true, coverage: 'pty-spawn', verdict: 'healthy', durationMs: 5 }
      }
    }
  }
}

function makeSlot() {
  return {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: execCommand is mocked for all remote commands.
    conn: {} as OrcadHostTransport,
    host: getRemoteHostPlatform('linux-x64'),
    remoteHome: REMOTE_HOME,
    nodePath: '/usr/bin/node',
    userDataDir: USER_DATA_DIR,
    bindHost: '127.0.0.1',
    port: 6768
  }
}

function createScriptedRemoteHost(options: { entries: string[]; daemonInventoryOutput: string }): {
  commands: string[]
  moved: string[]
  removed: string[]
} {
  const recordJson = JSON.stringify(threeHopRecord())
  const commands: string[] = []
  const moved: string[] = []
  const removed: string[] = []

  remote.exec = (command: string): string => {
    commands.push(command)
    if (command.includes('orcad-active.json')) {
      return `${ORCAD_RECORD_PRESENT_MARKER}\n${recordJson}`
    }
    if (command.includes('transaction.json')) {
      return `${ORCAD_RECORD_ABSENT_MARKER}\n`
    }
    if (command.includes(ORCAD_DAEMON_INVENTORY_DONE)) {
      return options.daemonInventoryOutput
    }
    if (command.includes('-mindepth 1 -maxdepth 1 -type d')) {
      return `${options.entries.join('\n')}\n`
    }
    if (command.includes('.gc-tombstone.') && command.includes('MOVED')) {
      const match = /orcad-[^\s/'"]+/.exec(command)
      if (match) {
        moved.push(match[0])
      }
      return 'MOVED\n'
    }
    if (command.includes('.gc-tombstone.') && command.includes('rm -rf')) {
      const match = /orcad-[^\s/'"]+/.exec(command)
      if (match) {
        removed.push(match[0])
      }
      return ''
    }
    if (command.includes('.gc-claim')) {
      if (command.includes('echo RELEASED')) {
        return 'RELEASED\n'
      }
      if (command.includes('echo OWNED')) {
        return 'OWNED\n'
      }
      if (command.includes('mkdir')) {
        return 'OK\n'
      }
      return ''
    }
    if (command.includes('echo LOCKED') || command.includes('echo OPEN')) {
      return 'OPEN\n'
    }
    if (command.includes('.install-complete')) {
      return 'COMPLETE\n'
    }
    if (command.includes('orcad_reused')) {
      return 'DEAD\n'
    }
    return ''
  }

  return { commands, moved, removed }
}

describe('managed version GC multi-generation daemon pinning (#04)', () => {
  it('resolves slot versions across POSIX, symlinked home, and Windows paths and flags unknown paths', () => {
    expect(
      orcadSlotVersionFromPath(`${REMOTE_BASE}/orcad-${VERSION_A_V68}/daemon-entry.js`, REMOTE_BASE)
    ).toEqual({ version: VERSION_A_V68 })
    expect(
      orcadSlotVersionFromPath(
        `/var/home/u/.orca-remote/orcad-${VERSION_A_V68}/daemon-entry.js`,
        REMOTE_BASE
      )
    ).toEqual({ version: VERSION_A_V68 })
    expect(
      orcadSlotVersionFromPath(
        `C:\\Users\\u\\.orca-remote\\orcad-${VERSION_A_V68}\\daemon-entry.js`,
        'C:\\Users\\u\\.orca-remote'
      )
    ).toEqual({ version: VERSION_A_V68 })
    expect(orcadSlotVersionFromPath(`${REMOTE_BASE}/unrecognized/daemon.js`, REMOTE_BASE)).toBe(
      'unknown'
    )
    expect(orcadSlotVersionFromPath('/opt/orca/daemon-entry.js', REMOTE_BASE)).toBe('outside')
  })

  it('pins every live daemon generation in orcadGcPinnedDirNames', () => {
    const record = threeHopRecord()
    expect(record.active).toBe(VERSION_C2_V75)
    expect(record.previous).toBe(VERSION_B_V75)
    const pinned = orcadGcPinnedDirNames(record, [VERSION_A_V68, VERSION_B_V75])
    expect(pinned).toEqual([
      `orcad-${VERSION_C2_V75}`,
      `orcad-${VERSION_B_V75}`,
      `orcad-${VERSION_A_V68}`
    ])
  })

  it('pins A (v68) across a 3-hop A->B->C2 upgrade when readiness reports all live generations', async () => {
    const host = createScriptedRemoteHost({
      entries: [
        `orcad-${VERSION_OLD0}`,
        `orcad-${VERSION_A_V68}`,
        `orcad-${VERSION_B_V75}`,
        `orcad-${VERSION_C2_V75}`
      ],
      daemonInventoryOutput: [
        `LIVE_RECORD ${JSON.stringify({
          pid: 101,
          entryPath: `${REMOTE_BASE}/orcad-${VERSION_A_V68}/daemon-entry.js`,
          appVersion: VERSION_A_V68
        })}`,
        `LIVE_RECORD ${JSON.stringify({
          pid: 202,
          entryPath: `${REMOTE_BASE}/orcad-${VERSION_B_V75}/bin/orca-terminal-host`,
          appVersion: VERSION_B_V75
        })}`,
        ORCAD_DAEMON_INVENTORY_DONE
      ].join('\n')
    })

    const readiness = readinessWithGenerations([
      {
        protocolVersion: 68,
        buildVersion: VERSION_A_V68,
        entryPath: `${REMOTE_BASE}/orcad-${VERSION_A_V68}/daemon-entry.js`
      },
      {
        protocolVersion: 75,
        buildVersion: VERSION_B_V75,
        entryPath: `${REMOTE_BASE}/orcad-${VERSION_B_V75}/bin/orca-terminal-host`
      }
    ])

    expect(provenLiveDaemonVersions(readiness, REMOTE_BASE)).toEqual([VERSION_A_V68, VERSION_B_V75])

    const clean = await pruneManagedOrcadVersions({
      slot: makeSlot(),
      serverTarget: 'linux-x64-glibc',
      activeVersion: VERSION_C2_V75,
      readiness
    })

    expect(clean).toBe(true)
    // A (v68), B (v75), and C2 (v75) must NEVER be touched; only dead OLD0 is reclaimed.
    expect(host.moved).toEqual([`orcad-${VERSION_OLD0}`])
    expect(host.removed).not.toContain(`orcad-${VERSION_A_V68}`)
    expect(host.removed).not.toContain(`orcad-${VERSION_B_V75}`)
    expect(host.removed).not.toContain(`orcad-${VERSION_C2_V75}`)
  })

  it('pins A (v68) via remote daemon inventory even when an older server omits liveGenerations', async () => {
    const host = createScriptedRemoteHost({
      entries: [`orcad-${VERSION_A_V68}`, `orcad-${VERSION_B_V75}`, `orcad-${VERSION_C2_V75}`],
      daemonInventoryOutput: [
        `LIVE_RECORD ${JSON.stringify({
          pid: 101,
          entryPath: `${REMOTE_BASE}/orcad-${VERSION_A_V68}/daemon-entry.js`,
          appVersion: '1.4.214-custom.0.6.0'
        })}`,
        `LIVE_RECORD ${JSON.stringify({
          pid: 202,
          entryPath: `${REMOTE_BASE}/orcad-${VERSION_B_V75}/bin/orca-terminal-host`,
          appVersion: VERSION_B_V75
        })}`,
        ORCAD_DAEMON_INVENTORY_DONE
      ].join('\n')
    })

    const legacyReadiness = readinessWithGenerations(undefined)
    expect(provenLiveDaemonVersions(legacyReadiness, REMOTE_BASE)).toBeUndefined()

    const clean = await pruneManagedOrcadVersions({
      slot: makeSlot(),
      serverTarget: 'linux-x64-glibc',
      activeVersion: VERSION_C2_V75,
      readiness: legacyReadiness
    })

    // A was kept because its v68 daemon is alive; host is not yet fully clean so GC will retry later.
    expect(clean).toBe(false)
    expect(host.moved).toEqual([])
    expect(host.removed).toEqual([])
  })

  it('skips GC when readiness liveGenerations is null or contains an unidentified generation', async () => {
    const host = createScriptedRemoteHost({
      entries: [`orcad-${VERSION_A_V68}`, `orcad-${VERSION_B_V75}`, `orcad-${VERSION_C2_V75}`],
      daemonInventoryOutput: ORCAD_DAEMON_INVENTORY_DONE
    })

    const incompleteReadiness = readinessWithGenerations(null)
    expect(provenLiveDaemonVersions(incompleteReadiness, REMOTE_BASE)).toBeNull()
    expect(
      await pruneManagedOrcadVersions({
        slot: makeSlot(),
        serverTarget: 'linux-x64-glibc',
        activeVersion: VERSION_C2_V75,
        readiness: incompleteReadiness
      })
    ).toBe(false)

    const unidentifiedReadiness = readinessWithGenerations([
      { protocolVersion: 68, buildVersion: null, entryPath: null }
    ])
    expect(provenLiveDaemonVersions(unidentifiedReadiness, REMOTE_BASE)).toBeNull()
    expect(
      await pruneManagedOrcadVersions({
        slot: makeSlot(),
        serverTarget: 'linux-x64-glibc',
        activeVersion: VERSION_C2_V75,
        readiness: unidentifiedReadiness
      })
    ).toBe(false)

    expect(host.commands).toEqual([])
    expect(host.moved).toEqual([])
  })

  it('skips GC when the remote live daemon inventory probe reports incomplete or unverifiable state', async () => {
    expect(parseRemoteLiveDaemonInventory('INCOMPLETE\n', REMOTE_BASE)).toBeNull()
    expect(parseRemoteLiveDaemonInventory('UNKNOWN\n', REMOTE_BASE)).toBeNull()
    expect(parseRemoteLiveDaemonInventory('', REMOTE_BASE)).toBeNull()
    expect(
      parseRemoteLiveDaemonInventory(
        `LIVE_RECORD {"pid":101}\n${ORCAD_DAEMON_INVENTORY_DONE}\n`,
        REMOTE_BASE
      )
    ).toBeNull()

    const host = createScriptedRemoteHost({
      entries: [`orcad-${VERSION_A_V68}`, `orcad-${VERSION_B_V75}`, `orcad-${VERSION_C2_V75}`],
      daemonInventoryOutput: 'INCOMPLETE\n'
    })

    const clean = await pruneManagedOrcadVersions({
      slot: makeSlot(),
      serverTarget: 'linux-x64-glibc',
      activeVersion: VERSION_C2_V75,
      readiness: readinessWithGenerations(undefined)
    })

    expect(clean).toBe(false)
    expect(host.moved).toEqual([])
    expect(host.removed).toEqual([])
  })

  it('fails closed on Windows orphan token-only evidence and live named pipes without a matching PID (#04)', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'orcad-win-daemon-ops-'))
    const scriptPath = join(tempDir, 'host-script.js')
    writeFileSync(scriptPath, ORCAD_WINDOWS_HOST_SCRIPT, 'utf8')
    try {
      // Exact Codex Round 2 #04 counterexample: Windows daemon dir containing only daemon-v68.token and no .pid.
      const tokenOnlyRoot = join(tempDir, 'token-only')
      mkdirSync(join(tokenOnlyRoot, 'daemon'), { recursive: true })
      writeFileSync(join(tokenOnlyRoot, 'daemon', 'daemon-v68.token'), 'secret-token')

      const tokenOnlyOut = execFileSync(
        process.execPath,
        [scriptPath, 'live-daemon-generations', tokenOnlyRoot],
        { encoding: 'utf8' }
      )
      expect(tokenOnlyOut.trim()).toBe(ORCAD_DAEMON_INVENTORY_INCOMPLETE)
      expect(parseRemoteLiveDaemonInventory(tokenOnlyOut, REMOTE_BASE)).toBeNull()

      // Orphan token under daemon/relay must also report INCOMPLETE.
      const relayTokenRoot = join(tempDir, 'relay-token-only')
      mkdirSync(join(relayTokenRoot, 'daemon', 'relay'), { recursive: true })
      writeFileSync(join(relayTokenRoot, 'daemon', 'relay', 'daemon-v75.token'), 'relay-token')
      const relayOut = execFileSync(
        process.execPath,
        [scriptPath, 'live-daemon-generations', relayTokenRoot],
        { encoding: 'utf8' }
      )
      expect(relayOut.trim()).toBe(ORCAD_DAEMON_INVENTORY_INCOMPLETE)

      // Dead PID + no pipe proves dead on Windows.
      const deadRoot = join(tempDir, 'dead-pid')
      const deadDaemonDir = join(deadRoot, 'daemon')
      mkdirSync(deadDaemonDir, { recursive: true })
      writeFileSync(join(deadDaemonDir, 'daemon-v68.pid'), JSON.stringify({ pid: 999_999 }))
      const deadOut = execFileSync(
        process.execPath,
        [scriptPath, 'live-daemon-generations', deadRoot],
        { encoding: 'utf8' }
      )
      expect(deadOut.trim()).toBe(ORCAD_DAEMON_INVENTORY_DONE)

      // On Windows, a dead PID with a live named pipe listening for that generation must fail closed as INCOMPLETE.
      if (process.platform === 'win32') {
        const pipeRoot = join(tempDir, 'live-pipe')
        const pipeDaemonDir = join(pipeRoot, 'daemon')
        mkdirSync(pipeDaemonDir, { recursive: true })
        writeFileSync(join(pipeDaemonDir, 'daemon-v68.pid'), JSON.stringify({ pid: 999_999 }))
        const suffix = createHash('sha256').update(pipeDaemonDir).digest('hex').slice(0, 12)
        const pipePath = `\\\\?\\pipe\\orca-terminal-host-v68-${suffix}`
        const server = createServer((socket) => socket.end())
        await new Promise<void>((resolve) => server.listen(pipePath, resolve))
        try {
          const pipeOut = execFileSync(
            process.execPath,
            [scriptPath, 'live-daemon-generations', pipeRoot],
            { encoding: 'utf8' }
          )
          expect(pipeOut.trim()).toBe(ORCAD_DAEMON_INVENTORY_INCOMPLETE)
        } finally {
          await new Promise<void>((resolve) => server.close(() => resolve()))
        }
      }
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('treats POSIX orphan tokens and version-only records without resolved slot paths as incomplete without suppressing argv fallback (#04)', async () => {
    const posixCmd = orcadRemoteLiveDaemonInventoryCommand(
      getRemoteHostPlatform('linux-x64'),
      USER_DATA_DIR
    )
    // Missing .pid for any discovered generation (.token, .pid.hold-*, .sock) must emit INCOMPLETE unconditionally.
    expect(posixCmd).toContain('daemon-v*.pid.hold-*')
    expect(posixCmd).toContain(
      `if [ ! -e "$orcad_pf" ]; then echo ${ORCAD_DAEMON_INVENTORY_INCOMPLETE}; exit 0; fi;`
    )

    // Version-only records without a resolved slot path (plain app version OR content-versioned without path) fail closed.
    expect(
      parseRemoteLiveDaemonInventory(
        `LIVE_RECORD ${JSON.stringify({ pid: 101, appVersion: '1.4.214-custom.0.6.0' })}\n${ORCAD_DAEMON_INVENTORY_DONE}\n`,
        REMOTE_BASE
      )
    ).toBeNull()
    expect(
      parseRemoteLiveDaemonInventory(
        `LIVE_RECORD ${JSON.stringify({ pid: 101, appVersion: VERSION_A_V68 })}\n${ORCAD_DAEMON_INVENTORY_DONE}\n`,
        REMOTE_BASE
      )
    ).toBeNull()

    // Plain appVersion must NOT suppress argv fallback when argv names the content-versioned slot.
    expect(
      parseRemoteLiveDaemonInventory(
        [
          `LIVE_RECORD ${JSON.stringify({ pid: 101, appVersion: '1.4.214-custom.0.6.0' })}`,
          `LIVE_ARGV /usr/bin/node ${REMOTE_BASE}/orcad-${VERSION_A_V68}/daemon-entry.js --socket /tmp/x`,
          ORCAD_DAEMON_INVENTORY_DONE
        ].join('\n'),
        REMOTE_BASE
      )
    ).toEqual([`orcad-${VERSION_A_V68}`])

    // Readiness version-only plain app version (cannot name an installed content-versioned slot) also fails closed.
    const plainVersionReadiness = readinessWithGenerations([
      { protocolVersion: 68, buildVersion: '1.4.214-custom.0.6.0', entryPath: null }
    ])
    expect(provenLiveDaemonVersions(plainVersionReadiness, REMOTE_BASE)).toBeNull()

    // End-to-end: version-only record without slot path skips GC and removes nothing.
    const host = createScriptedRemoteHost({
      entries: [
        `orcad-${VERSION_OLD0}`,
        `orcad-${VERSION_A_V68}`,
        `orcad-${VERSION_B_V75}`,
        `orcad-${VERSION_C2_V75}`
      ],
      daemonInventoryOutput: [
        `LIVE_RECORD ${JSON.stringify({ pid: 101, appVersion: '1.4.214-custom.0.6.0' })}`,
        ORCAD_DAEMON_INVENTORY_DONE
      ].join('\n')
    })
    const clean = await pruneManagedOrcadVersions({
      slot: makeSlot(),
      serverTarget: 'linux-x64-glibc',
      activeVersion: VERSION_C2_V75,
      readiness: readinessWithGenerations(undefined)
    })
    expect(clean).toBe(false)
    expect(host.moved).toEqual([])
    expect(host.removed).toEqual([])
  })

  it('rechecks live daemon inventory under the GC claim and refuses removal if inventory degrades mid-pass (#04)', async () => {
    let inventoryCalls = 0
    const recordJson = JSON.stringify(threeHopRecord())
    const moved: string[] = []
    remote.exec = (command: string): string => {
      if (command.includes('orcad-active.json')) {
        return `${ORCAD_RECORD_PRESENT_MARKER}\n${recordJson}`
      }
      if (command.includes('transaction.json')) {
        return `${ORCAD_RECORD_ABSENT_MARKER}\n`
      }
      if (command.includes(ORCAD_DAEMON_INVENTORY_DONE)) {
        inventoryCalls += 1
        // First scan (candidate filtering) sees only B; claim-time recheck sees incomplete inventory!
        return inventoryCalls === 1
          ? [
              `LIVE_RECORD ${JSON.stringify({
                pid: 202,
                entryPath: `${REMOTE_BASE}/orcad-${VERSION_B_V75}/bin/orca-terminal-host`,
                appVersion: VERSION_B_V75
              })}`,
              ORCAD_DAEMON_INVENTORY_DONE
            ].join('\n')
          : `${ORCAD_DAEMON_INVENTORY_INCOMPLETE}\n`
      }
      if (command.includes('-mindepth 1 -maxdepth 1 -type d')) {
        return [`orcad-${VERSION_OLD0}`, `orcad-${VERSION_B_V75}`, `orcad-${VERSION_C2_V75}`].join(
          '\n'
        )
      }
      if (command.includes('.gc-tombstone.') && command.includes('MOVED')) {
        moved.push(command)
        return 'MOVED\n'
      }
      if (command.includes('.gc-claim')) {
        if (command.includes('echo RELEASED')) {
          return 'RELEASED\n'
        }
        if (command.includes('echo OWNED')) {
          return 'OWNED\n'
        }
        if (command.includes('mkdir')) {
          return 'OK\n'
        }
        return ''
      }
      if (command.includes('echo LOCKED') || command.includes('echo OPEN')) {
        return 'OPEN\n'
      }
      if (command.includes('.install-complete')) {
        return 'COMPLETE\n'
      }
      if (command.includes('orcad_reused')) {
        return 'DEAD\n'
      }
      return ''
    }

    const clean = await pruneManagedOrcadVersions({
      slot: makeSlot(),
      serverTarget: 'linux-x64-glibc',
      activeVersion: VERSION_C2_V75,
      readiness: readinessWithGenerations(undefined)
    })
    expect(clean).toBe(false)
    expect(inventoryCalls).toBeGreaterThanOrEqual(2)
    expect(moved).toEqual([])
  })
})
