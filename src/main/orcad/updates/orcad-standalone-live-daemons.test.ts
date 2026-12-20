import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  daemonRuntimeDirFor,
  relayRuntimeDirFor
} from '../../daemon/endpoint/publication/daemon-runtime-dir'
import {
  getDaemonPidPath,
  getDaemonSocketPath,
  getDaemonTokenPath,
  publishDaemonPidFile
} from '../../daemon/launch/daemon-spawner'
import {
  emptyOrcadActivationRecord,
  serializeOrcadActivationRecord
} from '../../managed-server/activation/orcad-activation-record'
import type { OrcadHostTransport } from '../../managed-server/install/orcad-host-transport'
import { getRemoteHostPlatform } from '../../ssh/remote-host/ssh-remote-platform'
import { gcStandaloneOrcadSlots } from './orcad-remote-updater-staging'

const host = getRemoteHostPlatform('linux-x64')
const version = (c: string): string => `0.1.0+${c.repeat(12)}`
const sha = (c: string): string => c.repeat(64)
const [A, B, C, D, E] = ['a', 'b', 'c', 'd', 'e'].map(version)

const DAEMON_SOURCE = `
const net = require('node:net')
const server = net.createServer((socket) => socket.on('error', () => {}))
server.listen(process.argv[process.argv.indexOf('--socket') + 1], () => process.stdout.write('ready'))
`

const cleanups: (() => Promise<void> | void)[] = []
afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

async function makeTwoCutoverProfile() {
  const userDataPath = await realpath(await mkdtemp(join(tmpdir(), 'orcad-relay-gc-')))
  cleanups.push(() => rm(userDataPath, { recursive: true, force: true }))
  const remoteRoot = join(userDataPath, '.orca-remote')
  const runtimeDir = daemonRuntimeDirFor(userDataPath)
  await mkdir(join(remoteRoot, 'runtimes'), { recursive: true })
  await mkdir(runtimeDir, { recursive: true })
  const slotDir = (fullVersion: string): string => join(remoteRoot, `orcad-${fullVersion}`)
  const runtimePath = (digest: string): string => join(remoteRoot, 'runtimes', `node-${digest}`)
  for (const [fullVersion, c] of [
    [A, 'a'],
    [B, 'b'],
    [C, 'c'],
    [D, 'd'],
    [E, 'e']
  ] as const) {
    const dir = slotDir(fullVersion)
    const digest = sha(c)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, '.version'), fullVersion)
    await writeFile(join(dir, '.runtime-node'), `${digest}\n`)
    await writeFile(join(dir, 'daemon-entry.js'), DAEMON_SOURCE)
    await writeFile(join(dir, '.install-complete'), '')
    await mkdir(join(runtimePath(digest), 'bin'), { recursive: true })
    await writeFile(join(runtimePath(digest), 'bin', 'node'), '#!/bin/sh\n', { mode: 0o755 })
    await writeFile(join(runtimePath(digest), '.verified'), '')
  }
  // Cutover A -> B -> C leaves record={ active: C, previous: B }; A is outside active/previous.
  await writeFile(
    join(remoteRoot, 'orcad-active.json'),
    serializeOrcadActivationRecord({ ...emptyOrcadActivationRecord(), active: C, previous: B })
  )
  return { userDataPath, remoteRoot, runtimeDir, slotDir, runtimePath }
}

describe('standalone two-root relay GC pinning (N06)', () => {
  it('pins a live generation-A relay in daemon/relay across two cutovers (A -> B -> C) and fails closed on unknown relay inventory', async () => {
    const profile = await makeTwoCutoverProfile()
    const primaryDir = daemonRuntimeDirFor(profile.userDataPath)
    const relayDir = relayRuntimeDirFor(primaryDir)
    const recordJson = await readFile(join(profile.remoteRoot, 'orcad-active.json'), 'utf8')
    const moved: string[] = []
    const runtimeStoreCommands: string[] = []
    const scannedDirs: string[] = []

    const runScripted = (command: string): string => {
      if (command.includes('__ORCA_RUNTIME_STORE__OK')) {
        runtimeStoreCommands.push(command)
        return '__ORCA_RUNTIME_STORE__OK\n'
      }
      if (command.includes('orcad-active.json')) {
        return `__ORCAD_RECORD_PRESENT__\n${recordJson}`
      }
      if (command.includes('transaction.json')) {
        return '__ORCAD_RECORD_ABSENT__\n'
      }
      if (command.includes("-name 'orcad-*'")) {
        return [A, B, C, D, E].map((v) => `orcad-${v}`).join('\n')
      }
      if (command.includes('.gc-tombstone.') && command.includes('MOVED')) {
        const match = /orcad-[0-9]+\.[0-9]+\.[0-9]+\+[0-9a-f]+/.exec(command)
        if (match) {
          moved.push(match[0])
        }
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
      if (command.includes('.store-lock')) {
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
    const execChannel: OrcadHostTransport['exec'] = async (command: string) => {
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      const channel = Object.assign(stdout, {
        stdin: new PassThrough(),
        stderr,
        close: () => {
          stdout.destroy()
          stderr.destroy()
        }
      })
      const output = runScripted(command)
      setImmediate(() => {
        if (output) {
          stdout.write(output)
        }
        stdout.end()
        stderr.end()
        channel.emit('exit', 0)
        channel.emit('close', 0)
      })
      return channel
    }
    const scriptedConn: OrcadHostTransport = {
      exec: execChannel,
      execWithClosedStdin: execChannel,
      usesSystemSshTransport: () => false,
      getConnectGeneration: () => 1,
      writeFile: async () => {},
      uploadDirectory: async () => {},
      getTarget: () => ({ kind: 'local', id: 'local', label: 'local' })
    }
    Object.assign(scriptedConn, { cleanupTransport: scriptedConn })

    // Generation A lives ONLY in daemon/relay while primary runs C.
    const result = await gcStandaloneOrcadSlots({
      userDataPath: profile.userDataPath,
      host,
      installRoot: profile.slotDir(C),
      conn: scriptedConn,
      listDaemonGenerations: async (dir) => {
        scannedDirs.push(dir)
        if (dir === primaryDir) {
          return [{ protocolVersion: 75, entryPath: join(profile.slotDir(C), 'daemon-entry.js') }]
        }
        if (dir === relayDir) {
          return [{ protocolVersion: 68, entryPath: join(profile.slotDir(A), 'daemon-entry.js') }]
        }
        return []
      }
    })

    expect(result).toEqual({ state: 'collected' })
    expect(scannedDirs).toContain(primaryDir)
    expect(scannedDirs).toContain(relayDir)
    expect(moved).not.toContain(`orcad-${A}`)
    expect(moved).not.toContain(`orcad-${B}`)
    expect(moved).not.toContain(`orcad-${C}`)
    expect(moved).toContain(`orcad-${E}`)
    expect(runtimeStoreCommands.join('\n')).toContain(sha('a'))
    expect(runtimeStoreCommands.join('\n')).not.toContain(sha('e'))

    // Incomplete/unverifiable daemon/relay inventory fails closed and blocks all collection.
    moved.length = 0
    const blocked = await gcStandaloneOrcadSlots({
      userDataPath: profile.userDataPath,
      host,
      installRoot: profile.slotDir(C),
      conn: scriptedConn,
      listDaemonGenerations: async (dir) => (dir === primaryDir ? [] : null)
    })
    expect(blocked.state).toBe('blocked')
    expect(moved).toEqual([])
  })

  it.skipIf(process.platform === 'win32')(
    'keeps the real slot and runtime of a live generation-A relay process in daemon/relay across two cutovers',
    async () => {
      const profile = await makeTwoCutoverProfile()
      const relayDir = relayRuntimeDirFor(profile.runtimeDir)
      const socketPath = getDaemonSocketPath(relayDir, 9010)
      await mkdir(dirname(socketPath), { recursive: true })
      const entryPath = join(profile.slotDir(A), 'daemon-entry.js')
      const relay = spawn(
        process.execPath,
        [entryPath, '--socket', socketPath, '--token', getDaemonTokenPath(relayDir, 9010)],
        { stdio: ['ignore', 'pipe', 'inherit'] }
      )
      cleanups.push(async () => {
        relay.kill('SIGKILL')
        await rm(socketPath, { force: true })
      })
      await once(relay.stdout!, 'data')
      publishDaemonPidFile(getDaemonPidPath(relayDir, 9010), {
        pid: relay.pid!,
        startedAtMs: null,
        entryPath
      })

      await expect(
        gcStandaloneOrcadSlots({
          userDataPath: profile.userDataPath,
          host,
          installRoot: profile.slotDir(C)
        })
      ).resolves.toEqual({ state: 'collected' })

      expect(existsSync(join(profile.slotDir(A), 'daemon-entry.js'))).toBe(true)
      expect(existsSync(join(profile.runtimePath(sha('a')), 'bin', 'node'))).toBe(true)
      expect(existsSync(profile.slotDir(E))).toBe(false)
    }
  )
})
