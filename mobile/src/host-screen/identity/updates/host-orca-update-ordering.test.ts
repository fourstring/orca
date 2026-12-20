import { describe, expect, it, vi } from 'vitest'
import type { RpcClient } from '../../../transport/rpc/rpc-client-contract'
import type { RpcClientContextValue } from '../../../transport/connection/rpc-client-context-contract'
import {
  downloadHostOrcaUpdate,
  readHostOrcaUpdate,
  readHostOrcaUpdateState,
  recheckHostOrcaUpdate,
  refreshHostOrcaRestartImpact,
  restartHostOrcaUpdate,
  settleHostOrcaUpdate,
  subscribeHostOrcaUpdate
} from './host-orca-update'
import { hostOrcaUpdateKey } from './host-orca-update-transport'

type FakeHost = {
  appVersion: string
  runtimeId: string
  status: {
    state: string
    version?: string
    failurePhase?: 'download' | 'install'
    message?: string
    delayedUpdate?: { version: string; releasedAt: string; availableAt: string; delayDays: number }
  }
  ssh: string[]
  chats: string[]
  unconfirmableActiveChatCount?: number
  enforceChatConfirmation?: boolean
  support: { installMode: string; automatic: boolean; reason: string; manualOnly?: boolean }
  lastInstallParams?: unknown
  /** Keeps one method's reply back until released; `reached` once it was asked. */
  hold: { method: string; release: Promise<void>; reached: boolean } | null
}

// A computer whose updater offers 2.0.0 and restarts onto it.
function computer(hostId: string) {
  const host: FakeHost = {
    appVersion: '1.0.0',
    runtimeId: 'r1',
    status: { state: 'available', version: '2.0.0' },
    ssh: [],
    chats: [],
    support: { installMode: 'interactive', automatic: true, reason: 'available' },
    hold: null
  }
  const answer = (method: string, params?: unknown): unknown => {
    if (method === 'updater.download') {
      host.status = { state: 'downloaded', version: '2.0.0' }
    } else if (method === 'updater.install') {
      if (host.enforceChatConfirmation) {
        if ((host.unconfirmableActiveChatCount ?? 0) > 0) {
          host.status = {
            state: 'error',
            failurePhase: 'install',
            version: host.status.version,
            message: 'remote_update_chats_unconfirmable'
          }
          throw new Error('remote_update_chats_unconfirmable')
        }
        const confirmed = new Set(
          typeof params === 'object' &&
            params !== null &&
            'confirmedActiveChatIds' in params &&
            Array.isArray(params.confirmedActiveChatIds)
            ? params.confirmedActiveChatIds.filter((id): id is string => typeof id === 'string')
            : []
        )
        if (host.chats.length > 0 && !host.chats.every((id) => confirmed.has(id))) {
          host.status = {
            state: 'error',
            failurePhase: 'install',
            version: host.status.version,
            message: 'remote_update_chats_running'
          }
          throw new Error('remote_update_chats_running')
        }
      }
      // The new process is up by the restart wait's first read, so nothing waits on its poll.
      Object.assign(host, { appVersion: '2.0.0', runtimeId: 'r2', status: { state: 'idle' } })
      return { accepted: true, fromVersion: '1.0.0', targetVersion: '2.0.0', runtimeId: 'r1' }
    } else if (method === 'updater.restartImpact') {
      const chats = host.chats.map((sessionId) => ({
        sessionId,
        agent: 'claude',
        worktreeId: null,
        title: `Chat ${sessionId}`
      }))
      const plainSshTerminals = host.ssh.map((targetId) => ({ targetId, label: targetId }))
      return {
        chats,
        ...(host.unconfirmableActiveChatCount !== undefined
          ? { unconfirmableActiveChatCount: host.unconfirmableActiveChatCount }
          : {}),
        terminalPtyIds: [],
        plainSshTerminals
      }
    }
    const { appVersion, runtimeId, support, status } = host
    return { appVersion, runtimeId, support, status }
  }
  const client = {
    sendRequest: async (method: string, params?: unknown) => {
      if (method === 'updater.install') {
        host.lastInstallParams = params
      }
      // The host answers as it stands when asked, however late the reply arrives.
      let result: unknown
      try {
        result = answer(method, params)
      } catch (error) {
        return {
          id: method,
          ok: false,
          error: {
            code: 'rpc_error',
            message: error instanceof Error ? error.message : String(error)
          }
        }
      }
      const hold = host.hold
      if (hold?.method === method) {
        hold.reached = true
        await hold.release
      }
      return { id: method, ok: true, result }
    },
    getState: () => 'connected',
    notifyForeground: () => {}
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the store only sends requests and reads state.
  const rpc = client as unknown as RpcClient
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the store only looks up, holds and releases clients.
  const connections = {
    getAllClients: () => [{ hostId, client: rpc }],
    acquire: () => {},
    release: () => {}
  } as unknown as RpcClientContextValue
  return { host, rpc, connections }
}

function held(host: FakeHost, method: string) {
  let release = () => {}
  const hold = {
    method,
    release: new Promise<void>((resolve) => (release = resolve)),
    reached: false
  }
  host.hold = hold
  return { hold, release }
}

const sshShown = (hostId: string) => {
  const impact = readHostOrcaUpdateState(hostId).impact
  return impact?.state === 'ready' ? impact.impact.plainSshTerminals?.map((t) => t.targetId) : []
}

describe('Orca update store: the newest answer wins', () => {
  it('closing a finished sheet keeps a newer version a later read showed', async () => {
    const { host, rpc, connections } = computer('h-close')
    await readHostOrcaUpdate(rpc, 'h-close')
    await downloadHostOrcaUpdate(connections, 'h-close', 'Mac')
    await restartHostOrcaUpdate(connections, 'h-close')
    expect(host.lastInstallParams).toEqual({ expectedVersion: '2.0.0' })
    // Another client moves the computer on while the "Updated" sheet is still open.
    Object.assign(host, { appVersion: '3.0.0', runtimeId: 'r3', status: { state: 'idle' } })
    await readHostOrcaUpdate(rpc, 'h-close')
    settleHostOrcaUpdate('h-close')
    expect(readHostOrcaUpdateState('h-close').snapshot?.appVersion).toBe('3.0.0')
  })

  it("a late Restart recheck never replaces a newer sheet refresh's list", async () => {
    const { host, rpc, connections } = computer('h-impact')
    await readHostOrcaUpdate(rpc, 'h-impact')
    await downloadHostOrcaUpdate(connections, 'h-impact', 'Mac')
    host.ssh = ['a']
    const { hold, release } = held(host, 'updater.restartImpact')
    const restart = restartHostOrcaUpdate(connections, 'h-impact')
    await vi.waitFor(() => expect(hold.reached).toBe(true))
    host.hold = null
    host.ssh = ['a', 'b']
    await refreshHostOrcaRestartImpact(connections, 'h-impact')
    release()
    await restart
    expect(sshShown('h-impact')).toEqual(['a', 'b'])
  })

  it('preserves post-rollback failurePhase and version so mobile surfaces restart rollback errors', async () => {
    const { host, rpc } = computer('h-rollback')
    host.status = {
      state: 'error',
      message: 'Rolled back after failed candidate health check',
      failurePhase: 'install',
      version: '2.0.0'
    }
    await readHostOrcaUpdate(rpc, 'h-rollback')
    expect(readHostOrcaUpdateState('h-rollback').snapshot?.status).toEqual({
      state: 'error',
      message: 'Rolled back after failed candidate health check',
      failurePhase: 'install',
      version: '2.0.0'
    })
  })

  it('refuses stale Download, Retry, and Restart after restart and recovers via recheck', async () => {
    const { host, rpc, connections } = computer('h-stale')
    const calls: string[] = []
    const send = rpc.sendRequest
    rpc.sendRequest = async (method: string, params?: unknown) => {
      calls.push(method)
      return send(method, params)
    }
    const entryOf = (id: string) => readHostOrcaUpdateState(id).entry

    await readHostOrcaUpdate(rpc, 'h-stale')
    host.runtimeId = 'r2'
    calls.length = 0
    await downloadHostOrcaUpdate(connections, 'h-stale', 'Mac')
    expect(entryOf('h-stale')?.error).toBe('remote_update_runtime_changed')
    expect(calls).toEqual(['updater.getStatus'])

    calls.length = 0
    await downloadHostOrcaUpdate(connections, 'h-stale', 'Mac')
    expect(entryOf('h-stale')?.error).toBe('remote_update_runtime_changed')
    expect(calls).toEqual(['updater.getStatus'])

    // Check again on an idle restarted host settles to current without reusing r1.
    host.status = { state: 'idle' }
    await recheckHostOrcaUpdate(connections, 'h-stale', 'Mac')
    expect(entryOf('h-stale')).toMatchObject({ phase: 'current', runtimeId: 'r2' })

    const { host: h2, rpc: rpc2, connections: c2 } = computer('h-stale-restart')
    await readHostOrcaUpdate(rpc2, 'h-stale-restart')
    await downloadHostOrcaUpdate(c2, 'h-stale-restart', 'Mac')
    h2.runtimeId = 'r2'
    await restartHostOrcaUpdate(c2, 'h-stale-restart')
    expect(entryOf('h-stale-restart')?.error).toBe('remote_update_runtime_changed')
    expect(h2.lastInstallParams).toBeUndefined()

    // Check again when restarted host offers an update clears stale entry so Download can proceed.
    h2.status = { state: 'available', version: '2.0.0' }
    await recheckHostOrcaUpdate(c2, 'h-stale-restart', 'Mac')
    expect(entryOf('h-stale-restart')).toBeNull()
    expect(readHostOrcaUpdateState('h-stale-restart').snapshot?.runtimeId).toBe('r2')
  })

  it('avoids duplicate getStatus on relayed servers and handles recheck failures and mid-poll restarts', async () => {
    const { rpc, connections } = computer('h-relayed')
    const calls: string[] = []
    const send = rpc.sendRequest
    rpc.sendRequest = async (method: string, params?: unknown) => {
      calls.push(method)
      return send(method, params)
    }
    const key = hostOrcaUpdateKey('h-relayed', 'runtime:srv-1')
    await readHostOrcaUpdate(rpc, key)
    calls.length = 0
    await downloadHostOrcaUpdate(connections, key, 'Server')
    expect(calls.slice(0, 2)).toEqual(['updater.getStatus', 'updater.check'])

    // Pre-snapshot check rejection keeps needsRecheck so Check again stays available.
    const { host: h3, rpc: rpc3, connections: c3 } = computer('h-recheck-err')
    await readHostOrcaUpdate(rpc3, 'h-recheck-err')
    h3.runtimeId = 'r2'
    await downloadHostOrcaUpdate(c3, 'h-recheck-err', 'Mac')
    const baseSend = rpc3.sendRequest
    rpc3.sendRequest = async (method: string, params?: unknown) => {
      if (method === 'updater.check') {
        throw new Error('host_not_connected')
      }
      return baseSend(method, params)
    }
    await recheckHostOrcaUpdate(c3, 'h-recheck-err', 'Mac')
    expect(readHostOrcaUpdateState('h-recheck-err').entry).toMatchObject({
      phase: 'failed',
      error: 'host_not_connected',
      needsRecheck: true,
      targetVersion: '2.0.0'
    })

    // Mid-poll restart from r2 -> r3 preserves targetVersion and reports runtime_changed, not r3 idle/error.
    let polled = false
    rpc3.sendRequest = async (method: string, params?: unknown) => {
      if (method === 'updater.check') {
        h3.status = { state: 'checking' }
      } else if (method === 'updater.getStatus' && !polled) {
        polled = true
        h3.runtimeId = 'r3'
        h3.status = { state: 'idle' }
      }
      return baseSend(method, params)
    }
    await recheckHostOrcaUpdate(c3, 'h-recheck-err', 'Mac')
    expect(readHostOrcaUpdateState('h-recheck-err').entry).toMatchObject({
      phase: 'failed',
      error: 'remote_update_runtime_changed',
      needsRecheck: true,
      targetVersion: '2.0.0'
    })
  })

  it('publishes not-available transitions when delayedUpdate appears or clears', async () => {
    const { host, rpc } = computer('h-delayed')
    const delayedUpdate = {
      version: '2.0.0',
      releasedAt: '2026-12-10T00:00:00Z',
      availableAt: '2026-12-17T00:00:00Z',
      delayDays: 7
    }
    const plain = { state: 'not-available' }
    const published: unknown[] = []
    const stop = subscribeHostOrcaUpdate('h-delayed', () =>
      published.push(readHostOrcaUpdateState('h-delayed').snapshot?.status)
    )
    for (const status of [plain, { ...plain, delayedUpdate }, plain]) {
      host.status = status
      await readHostOrcaUpdate(rpc, 'h-delayed')
    }
    stop()
    expect(published).toEqual([plain, { ...plain, delayedUpdate }, plain])
  })

  it('keeps manualOnly so a server that can never update remotely is not called merely old', async () => {
    const { host, rpc } = computer('h-manual-only')
    host.support = { ...host.support, automatic: false, manualOnly: true }
    await readHostOrcaUpdate(rpc, 'h-manual-only')
    expect(readHostOrcaUpdateState('h-manual-only').snapshot?.support).toEqual(host.support)
  })

  it('forwards only still-running confirmedActiveChatIds after verifying target and impact (R34)', async () => {
    const { host, rpc, connections } = computer('h-confirm-chats')
    host.enforceChatConfirmation = true
    host.chats = ['chat-1', 'chat-2']
    await readHostOrcaUpdate(rpc, 'h-confirm-chats')
    await downloadHostOrcaUpdate(connections, 'h-confirm-chats', 'Server')

    // chat-2 ends before the user taps Restart: only still-running chat-1 is forwarded.
    host.chats = ['chat-1']
    await restartHostOrcaUpdate(connections, 'h-confirm-chats')
    expect(host.lastInstallParams).toEqual({
      expectedVersion: '2.0.0',
      confirmedActiveChatIds: ['chat-1']
    })
    expect(readHostOrcaUpdateState('h-confirm-chats').entry?.phase).toBe('updated')
  })

  it('re-presents the prompt without installing when a new chat or unconfirmable risk appears before install (R34)', async () => {
    const { host, rpc, connections } = computer('h-new-chat')
    host.enforceChatConfirmation = true
    host.chats = ['chat-1']
    await readHostOrcaUpdate(rpc, 'h-new-chat')
    await downloadHostOrcaUpdate(connections, 'h-new-chat', 'Server')

    // A second visible chat starts before Restart is tapped: re-prompt with both IDs instead of auto-approving.
    host.chats = ['chat-1', 'chat-2']
    await restartHostOrcaUpdate(connections, 'h-new-chat')
    expect(host.lastInstallParams).toBeUndefined()
    expect(readHostOrcaUpdateState('h-new-chat').entry?.phase).toBe('downloaded')
    const afterNewChat = readHostOrcaUpdateState('h-new-chat').impact
    expect(
      afterNewChat?.state === 'ready' ? afterNewChat.impact.chats.map((c) => c.sessionId) : []
    ).toEqual(['chat-1', 'chat-2'])

    // An unconfirmable session appears: block install and show stop-first state.
    host.unconfirmableActiveChatCount = 1
    await restartHostOrcaUpdate(connections, 'h-new-chat')
    expect(host.lastInstallParams).toBeUndefined()
    const afterUnconfirmable = readHostOrcaUpdateState('h-new-chat').impact
    expect(
      afterUnconfirmable?.state === 'ready'
        ? afterUnconfirmable.impact.unconfirmableActiveChatCount
        : undefined
    ).toBe(1)

    // Once the unconfirmable session stops, Check again refreshes impact without auto-restarting; next Restart succeeds.
    host.unconfirmableActiveChatCount = 0
    await restartHostOrcaUpdate(connections, 'h-new-chat')
    expect(host.lastInstallParams).toBeUndefined()
    await restartHostOrcaUpdate(connections, 'h-new-chat')
    expect(host.lastInstallParams).toEqual({
      expectedVersion: '2.0.0',
      confirmedActiveChatIds: ['chat-1', 'chat-2']
    })
    expect(readHostOrcaUpdateState('h-new-chat').entry?.phase).toBe('updated')
  })

  it('refuses forwarding confirmedActiveChatIds when downloaded version changes and refreshes prompt on a late-race chat (R34)', async () => {
    const {
      host: mismatchHost,
      rpc: mismatchRpc,
      connections: mismatchConns
    } = computer('h-version-swap')
    mismatchHost.chats = ['chat-1']
    await readHostOrcaUpdate(mismatchRpc, 'h-version-swap')
    await downloadHostOrcaUpdate(mismatchConns, 'h-version-swap', 'Server')
    mismatchHost.status = { state: 'downloaded', version: '2.1.0' }
    await restartHostOrcaUpdate(mismatchConns, 'h-version-swap')
    expect(mismatchHost.lastInstallParams).toBeUndefined()
    expect(readHostOrcaUpdateState('h-version-swap').entry).toMatchObject({
      phase: 'failed',
      error: 'remote_update_version_mismatch'
    })

    // Late race: chat-2 starts right between mobile's impact recheck and server's updater.install admission.
    const { host: raceHost, rpc: raceRpc, connections: raceConns } = computer('h-late-race')
    raceHost.enforceChatConfirmation = true
    raceHost.chats = ['chat-1']
    await readHostOrcaUpdate(raceRpc, 'h-late-race')
    await downloadHostOrcaUpdate(raceConns, 'h-late-race', 'Server')
    const baseSend = raceRpc.sendRequest
    let injectedRace = false
    raceRpc.sendRequest = async (method: string, params?: unknown) => {
      if (method === 'updater.install' && !injectedRace) {
        injectedRace = true
        raceHost.chats = ['chat-1', 'chat-2']
      }
      return baseSend(method, params)
    }
    await restartHostOrcaUpdate(raceConns, 'h-late-race')
    // Must stay on the downloaded confirm screen with refreshed [chat-1, chat-2], not dead-end in failed state.
    expect(readHostOrcaUpdateState('h-late-race').entry?.phase).toBe('downloaded')
    const refreshed = readHostOrcaUpdateState('h-late-race').impact
    expect(
      refreshed?.state === 'ready' ? refreshed.impact.chats.map((c) => c.sessionId) : []
    ).toEqual(['chat-1', 'chat-2'])

    // Confirming the refreshed list installs cleanly even though the prior refusal left host status in error/install.
    await restartHostOrcaUpdate(raceConns, 'h-late-race')
    expect(raceHost.lastInstallParams).toEqual({
      expectedVersion: '2.0.0',
      confirmedActiveChatIds: ['chat-1', 'chat-2']
    })
    expect(readHostOrcaUpdateState('h-late-race').entry?.phase).toBe('updated')
  })

  it('keeps downloaded stop-first state when a late unconfirmable session appears right at updater.install (R34)', async () => {
    const { host, rpc, connections } = computer('h-late-unconfirmable')
    host.enforceChatConfirmation = true
    host.chats = ['visible']
    host.unconfirmableActiveChatCount = 0
    await readHostOrcaUpdate(rpc, 'h-late-unconfirmable')
    await downloadHostOrcaUpdate(connections, 'h-late-unconfirmable', 'Server')

    const methods: string[] = []
    const baseSend = rpc.sendRequest
    let injectedInline = false
    rpc.sendRequest = async (method: string, params?: unknown) => {
      methods.push(method)
      if (method === 'updater.install' && !injectedInline) {
        injectedInline = true
        // Inline/Quick Chat starts right at install admission: server rejects with remote_update_chats_unconfirmable,
        // which shared remote-server-restart-chat-guard turns into a held (phase: 'available') entry.
        host.unconfirmableActiveChatCount = 1
      }
      return baseSend(method, params)
    }

    await restartHostOrcaUpdate(connections, 'h-late-unconfirmable')
    // Must stay in downloaded stop-first state (NEVER drop back to available/Download) and refresh restartImpact.
    expect(readHostOrcaUpdateState('h-late-unconfirmable').entry?.phase).toBe('downloaded')
    const afterRefusal = readHostOrcaUpdateState('h-late-unconfirmable').impact
    expect(afterRefusal?.state).toBe('ready')
    if (afterRefusal?.state === 'ready') {
      expect(afterRefusal.impact.chats.map((c) => c.sessionId)).toEqual(['visible'])
      expect(afterRefusal.impact.unconfirmableActiveChatCount).toBe(1)
    }
    expect(methods.slice(-2)).toEqual(['updater.install', 'updater.restartImpact'])

    // Once Quick Chat closes, tapping "Check again" refreshes impact WITHOUT auto-restarting.
    host.unconfirmableActiveChatCount = 0
    methods.length = 0
    await restartHostOrcaUpdate(connections, 'h-late-unconfirmable')
    expect(methods).not.toContain('updater.install')
    expect(readHostOrcaUpdateState('h-late-unconfirmable').entry?.phase).toBe('downloaded')
    const afterClear = readHostOrcaUpdateState('h-late-unconfirmable').impact
    expect(afterClear?.state).toBe('ready')
    if (afterClear?.state === 'ready') {
      expect(afterClear.impact.unconfirmableActiveChatCount).toBe(0)
    }

    // Subsequent explicit Restart installs with confirmedActiveChatIds.
    await restartHostOrcaUpdate(connections, 'h-late-unconfirmable')
    expect(host.lastInstallParams).toEqual({
      expectedVersion: '2.0.0',
      confirmedActiveChatIds: ['visible']
    })
    expect(readHostOrcaUpdateState('h-late-unconfirmable').entry?.phase).toBe('updated')
  })

  it('tracks addedChatIds when 5+ active chats swap [1,2,3,4,5] -> [1,2,3,4,6] before or during install (R43)', async () => {
    const { host, rpc, connections } = computer('h-five-chat-swap')
    host.enforceChatConfirmation = true
    host.chats = ['1', '2', '3', '4', '5']
    await readHostOrcaUpdate(rpc, 'h-five-chat-swap')
    await downloadHostOrcaUpdate(connections, 'h-five-chat-swap', 'Server')

    // Swap chat 5 -> chat 6 right before Restart is tapped: blocked pre-install and marks '6' as newly added.
    host.chats = ['1', '2', '3', '4', '6']
    await restartHostOrcaUpdate(connections, 'h-five-chat-swap')
    expect(host.lastInstallParams).toBeUndefined()
    expect(readHostOrcaUpdateState('h-five-chat-swap').entry?.phase).toBe('downloaded')
    const preSwapImpact = readHostOrcaUpdateState('h-five-chat-swap').impact
    expect(preSwapImpact?.state).toBe('ready')
    if (preSwapImpact?.state === 'ready') {
      expect(preSwapImpact.impact.chats.map((c) => c.sessionId)).toEqual(['1', '2', '3', '4', '6'])
      expect(preSwapImpact.addedChatIds).toEqual(['6'])
    }

    // Late swap right at updater.install admission: [1,2,3,4,6] -> [1,2,3,4,7] also refreshes with addedChatIds: ['7'].
    const baseSend = rpc.sendRequest
    let injectedLateSwap = false
    rpc.sendRequest = async (method: string, params?: unknown) => {
      if (method === 'updater.install' && !injectedLateSwap) {
        injectedLateSwap = true
        host.chats = ['1', '2', '3', '4', '7']
      }
      return baseSend(method, params)
    }
    await restartHostOrcaUpdate(connections, 'h-five-chat-swap')
    expect(readHostOrcaUpdateState('h-five-chat-swap').entry?.phase).toBe('downloaded')
    const lateSwapImpact = readHostOrcaUpdateState('h-five-chat-swap').impact
    expect(lateSwapImpact?.state).toBe('ready')
    if (lateSwapImpact?.state === 'ready') {
      expect(lateSwapImpact.impact.chats.map((c) => c.sessionId)).toEqual(['1', '2', '3', '4', '7'])
      expect(lateSwapImpact.addedChatIds).toEqual(['7'])
      expect(lateSwapImpact.confirmationNotAccepted).toBeUndefined()
    }

    // Reviewing and confirming the refreshed list forwards every active chat ID and updates.
    await restartHostOrcaUpdate(connections, 'h-five-chat-swap')
    expect(host.lastInstallParams).toEqual({
      expectedVersion: '2.0.0',
      confirmedActiveChatIds: ['1', '2', '3', '4', '7']
    })
    expect(readHostOrcaUpdateState('h-five-chat-swap').entry?.phase).toBe('updated')
  })

  it('does not fabricate a hidden session when an older desktop relay strips confirmedActiveChatIds (R44)', async () => {
    const { host, rpc, connections } = computer('h-old-relay')
    host.enforceChatConfirmation = true
    host.chats = ['visible']
    host.unconfirmableActiveChatCount = 0
    const key = hostOrcaUpdateKey('h-old-relay', 'runtime:srv-h4')
    await readHostOrcaUpdate(rpc, key)
    await downloadHostOrcaUpdate(connections, key, 'H4 Server')

    // Simulate a 0.6.0 desktop relay stripping confirmedActiveChatIds from updater.install.
    const baseSend = rpc.sendRequest
    let relayStripsConfirmation = true
    const observedInstallPayloads: unknown[] = []
    rpc.sendRequest = async (method: string, params?: unknown) => {
      if (method === 'updater.install' && relayStripsConfirmation) {
        observedInstallPayloads.push(params)
        const stripped =
          typeof params === 'object' && params !== null && 'expectedVersion' in params
            ? { expectedVersion: params.expectedVersion }
            : {}
        return baseSend(method, stripped)
      }
      return baseSend(method, params)
    }

    await restartHostOrcaUpdate(connections, key)
    // Mobile forwarded confirmedActiveChatIds, the old relay stripped it, and the H4 server safely rejected.
    expect(observedInstallPayloads).toEqual([
      { expectedVersion: '2.0.0', confirmedActiveChatIds: ['visible'] }
    ])
    expect(host.lastInstallParams).toEqual({ expectedVersion: '2.0.0' })
    expect(readHostOrcaUpdateState(key).entry?.phase).toBe('downloaded')
    const afterRelayRefusal = readHostOrcaUpdateState(key).impact
    expect(afterRelayRefusal?.state).toBe('ready')
    if (afterRelayRefusal?.state === 'ready') {
      // Must preserve real unconfirmableActiveChatCount=0 (NEVER fabricate 1) and flag confirmationNotAccepted.
      expect(afterRelayRefusal.impact.unconfirmableActiveChatCount).toBe(0)
      expect(afterRelayRefusal.impact.chats.map((c) => c.sessionId)).toEqual(['visible'])
      expect(afterRelayRefusal.confirmationNotAccepted).toBe(true)
      expect(afterRelayRefusal.unconfirmableRefusal).toBeUndefined()
    }

    // After stopping the active chat, Check again clears the blocked state without auto-restarting; next Restart succeeds.
    host.chats = []
    await restartHostOrcaUpdate(connections, key)
    expect(readHostOrcaUpdateState(key).entry?.phase).toBe('downloaded')
    const afterStopCheck = readHostOrcaUpdateState(key).impact
    expect(afterStopCheck?.state).toBe('ready')
    if (afterStopCheck?.state === 'ready') {
      expect(afterStopCheck.impact.chats).toEqual([])
      expect(afterStopCheck.confirmationNotAccepted).toBeUndefined()
    }
    relayStripsConfirmation = true
    await restartHostOrcaUpdate(connections, key)
    expect(readHostOrcaUpdateState(key).entry?.phase).toBe('updated')
  })
})
