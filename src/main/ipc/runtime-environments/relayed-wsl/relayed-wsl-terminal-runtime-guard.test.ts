// Real relayed-WSL final-hop identity guard regression: Client Main -> Parent Desktop
// (OrcaRuntimeRpcServer + MobileDesktopRelay) -> Downstream WSL hosts (R1/R2) over real E2EE
// WebSockets, with zero live-runtime refusal inside the synthetic downstream servers.
import '../../../runtime/rpc/dispatch/testing/unused-default-rpc-methods.test-fixture'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { WebSocket } from 'ws'
import { z } from 'zod'
import { setAppEnvironment } from '../../../../shared/app-lifecycle/app-environment'
import {
  pairedRuntimeConnectionFromOffer,
  type PairedRuntimeConnection
} from '../../../../shared/remote-runtime/pairing/paired-runtime-connection'
import { RemoteRuntimeClientError } from '../../../../shared/remote-runtime/remote-runtime-client-error'
import { RUNTIME_CLIENT_RELAY_RUNTIME_CAPABILITY } from '../../../../shared/remote-runtime/relay/mobile-desktop-relay-contract'
import { relayedWslExecutionHost } from '../../../../shared/remote-runtime/relay/relayed-wsl-host-id'
import { sendRemoteRuntimeRequestOnOwnSocket } from '../../../../shared/remote-runtime/requests/remote-runtime-request-own-socket'
import { WRITE_ACCEPTED } from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import { RELAY_TERMINAL_GUARD_CAPABILITY } from '../../../../shared/terminal/runtime-policy/relay-terminal-guard'
import { TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY } from '../../../../shared/terminal/runtime-policy/terminal-runtime-capabilities'
import { OrcaRuntimeService } from '../../../runtime/orca-runtime'
import { publishHostDescriptor } from '../../../runtime/hosts/platform-probe/host-descriptor'
import { defineMethod } from '../../../runtime/rpc/core'
import type { AuthenticatedMobileSocket } from '../../../runtime/rpc/mobile/mobile-socket-wiring'
import { STATUS_METHODS } from '../../../runtime/rpc/methods/host-management/status'
import { PAIRING_METHODS } from '../../../runtime/rpc/methods/pairing/pairing'
import { OrcaRuntimeRpcServer } from '../../../runtime/rpc/server/runtime-rpc'
import type { RpcBinarySender } from '../../../runtime/rpc/transports/rpc-binary-sender'
import type { WebSocketTransport } from '../../../runtime/rpc/transports/websocket/ws-transport'
import type { MobileDesktopRelayHosts } from '../../../runtime/mobile-desktop-relay/mobile-desktop-relay-hosts'
import {
  connectPhone,
  pair
} from '../../../runtime/mobile-desktop-relay/mobile-desktop-relay-phone.test-fixture'
import { rewriteRelayedPhoneRequest } from '../../../runtime/mobile-desktop-relay/relayed-phone-frames'

const { hostSnapshots, parentRuntime } = vi.hoisted(() => {
  const runtime: {
    id: string
    name: string
    pairingRevision: number
    runtimeId: string
    connection: PairedRuntimeConnection | null
  } = {
    id: 'windows',
    name: 'Windows',
    pairingRevision: 3,
    runtimeId: 'windows-runtime',
    connection: null
  }
  return { hostSnapshots: new Map<string, unknown>(), parentRuntime: runtime }
})

vi.mock('../../../runtime/rpc/server/pairing/wsl-orcad-runtime-children', () => ({
  hostsRuntimeChildren: () => true
}))
vi.mock('../connections/runtime-environment-request-connections', () => ({
  getRuntimeEnvironmentStatusSnapshot: (id: string) => hostSnapshots.get(id) ?? null
}))
vi.mock('../connections/runtime-environment-relay-link', () => ({
  clearRelayDialHolds: () => {},
  onRemoteRuntimeOneLinkReleased: () => () => {},
  relayedHostLinkOptions: () => ({})
}))
vi.mock('../connectivity/runtime-environment-manual-disconnect', () => ({
  isRuntimeEnvironmentManuallyDisconnected: () => false
}))
vi.mock('../../../../shared/remote-runtime/host-store/runtime-environment-store', () => ({
  resolveEnvironment: async (_path: string, id: string) => ({
    id,
    name: parentRuntime.name,
    pairingRevision: parentRuntime.pairingRevision,
    runtimeId: parentRuntime.runtimeId
  })
}))
vi.mock('../../../../shared/remote-runtime/host-catalog/runtime-environments', async (actual) => ({
  ...(await actual<object>()),
  getPreferredPairedRuntimeConnection: () => parentRuntime.connection!
}))

const { callRelayedWslHost } = await import('./relayed-wsl-host-calls')
const { closeRelayedWslHostConnection, relayedWslHostConnection } =
  await import('./relayed-wsl-host-connection')
const { prepareRelayedWslTerminalGuard } = await import('./relayed-wsl-terminal-guard')
const { clearRelayedWslHostRuntimeIdsForTests, relayedWslHostRuntimeId } =
  await import('./relayed-wsl-host-runtime-ids')

const TARGET = { pairedEnvironmentId: 'windows', hostEnvironmentId: 'wsl-ubuntu' }
const HANDLE = 'term-1'
const PTY_ID = 'pty-1'
const INCARNATION = 'inc-1'
const TerminalSendParams = z.looseObject({
  terminal: z.string(),
  text: z.string().optional(),
  enter: z.boolean().optional(),
  expectedIncarnationId: z.string().optional(),
  requireAgentStatus: z.string().optional(),
  requireWriteSettlement: z.boolean().optional()
})
const TerminalStatusParams = z.looseObject({
  terminal: z.string(),
  expectedIncarnationId: z.string().optional()
})
const GitHubDetailsParams = z.looseObject({
  ownerRepo: z.object({ owner: z.string(), repo: z.string() })
})
const REAL_HOST_INSTALLATION_ID = 'real-wsl-installation-id'

function callGuardedAgentStatus(expectedEnvironmentRuntimeId: string) {
  return callRelayedWslHost(appUserData, TARGET, {
    method: 'terminal.agentStatus',
    params: { terminal: HANDLE, expectedIncarnationId: INCARNATION },
    expectedEnvironmentRuntimeId
  })
}

function callGuardedTerminalSend(
  payload: { text?: string; enter?: boolean },
  expectedEnvironmentRuntimeId: string
) {
  return callRelayedWslHost(appUserData, TARGET, {
    method: 'terminal.send',
    params: {
      terminal: HANDLE,
      ...payload,
      expectedIncarnationId: INCARNATION,
      requireAgentStatus: 'sendable',
      requireWriteSettlement: true
    },
    expectedEnvironmentRuntimeId
  })
}

// Models a pre-r2 parent relay: advertises only runtime.client-relay.v1 and ignores
// expectedRelayedRuntimeId, forwarding guarded frames straight downstream if the client sends them.
class LegacyParentRelayServer extends OrcaRuntimeRpcServer {
  protected override async handleWebSocketMessage(
    rawMessage: string,
    reply: (response: string, method?: string) => void,
    sendBinary: RpcBinarySender,
    wsTransport?: WebSocketTransport,
    ws?: WebSocket,
    authenticatedDeviceToken?: string | null,
    authenticatedSocket?: AuthenticatedMobileSocket
  ): Promise<void> {
    let nextRaw = rawMessage
    let isStatusGet = false
    try {
      const parsed: unknown = JSON.parse(rawMessage)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        const record = Object.entries(parsed)
        isStatusGet = 'method' in parsed && parsed.method === 'status.get'
        if ('expectedRelayedRuntimeId' in parsed) {
          nextRaw = JSON.stringify(
            Object.fromEntries(record.filter(([key]) => key !== 'expectedRelayedRuntimeId'))
          )
        }
      }
    } catch {
      // Leave malformed JSON for the base handler.
    }
    const wrappedReply = (response: string, method?: string): void => {
      if (!isStatusGet) {
        reply(response, method)
        return
      }
      try {
        const parsed: unknown = JSON.parse(response)
        if (
          typeof parsed === 'object' &&
          parsed !== null &&
          'ok' in parsed &&
          parsed.ok === true &&
          'result' in parsed &&
          typeof parsed.result === 'object' &&
          parsed.result !== null &&
          'capabilities' in parsed.result &&
          Array.isArray(parsed.result.capabilities)
        ) {
          const filtered = parsed.result.capabilities.filter(
            (cap) => cap !== RELAY_TERMINAL_GUARD_CAPABILITY
          )
          reply(
            JSON.stringify({ ...parsed, result: { ...parsed.result, capabilities: filtered } }),
            method
          )
          return
        }
      } catch {
        // Fall through to raw reply.
      }
      reply(response, method)
    }
    await super.handleWebSocketMessage(
      nextRaw,
      wrappedReply,
      sendBinary,
      wsTransport,
      ws,
      authenticatedDeviceToken,
      authenticatedSocket
    )
  }
}

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const appUserData = makeTempDir('orca-relayed-wsl-term-app-')
setAppEnvironment({
  getPath: () => appUserData,
  getAppPath: () => appUserData,
  getVersion: () => '0.0.0',
  isPackaged: () => false,
  onWillQuit: () => {},
  exit: () => {},
  getAppMetrics: () => []
})

const cleanups: (() => Promise<void> | void)[] = []

beforeEach(() => {
  hostSnapshots.clear()
  clearRelayedWslHostRuntimeIdsForTests()
})

afterEach(async () => {
  closeRelayedWslHostConnection(TARGET.pairedEnvironmentId)
  for (const cleanup of cleanups.splice(0).toReversed()) {
    await cleanup()
  }
  for (const dir of tempDirs.splice(1)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

afterAll(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

type RecordedTerminalSend = {
  terminal: string
  payload: string
  expectedIncarnationId?: string
  requireAgentStatus?: string
  requireWriteSettlement?: boolean
}

async function startDownstreamWslHost(
  label: string,
  options: { includeIncarnationGuard?: boolean } = {}
) {
  const includeIncarnationGuard = options.includeIncarnationGuard !== false
  const runtime = new OrcaRuntimeService()
  const statusCalls: number[] = []
  const listCalls: number[] = []
  const agentStatusCalls: { terminal: string; expectedIncarnationId?: string }[] = []
  const terminalSends: RecordedTerminalSend[] = []
  const githubDetailsCalls: string[] = []
  let approvalRefusal: 'approval-unseen' | 'permission' | null = null
  const server = new OrcaRuntimeRpcServer({
    runtime,
    userDataPath: makeTempDir(`orca-relayed-wsl-term-${label}-`),
    methods: [
      ...PAIRING_METHODS,
      defineMethod({
        name: 'status.get',
        permission: 'workspace',
        share: 'not-shared',
        params: null,
        handler: () => {
          statusCalls.push(Date.now())
          const status = runtime.getStatus()
          const rawCapabilities = status.capabilities ?? []
          const capabilities = includeIncarnationGuard
            ? [...rawCapabilities]
            : rawCapabilities.filter(
                (cap) => cap !== TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY
              )
          return {
            ...status,
            capabilities,
            hostDescriptor: { installationId: REAL_HOST_INSTALLATION_ID }
          }
        }
      }),
      defineMethod({
        name: 'github.workItemDetails',
        permission: 'workspace',
        share: 'not-shared',
        params: GitHubDetailsParams,
        handler: (params) => {
          githubDetailsCalls.push(`${params.ownerRepo.owner}/${params.ownerRepo.repo}`)
          return { ownerRepo: params.ownerRepo }
        }
      }),
      defineMethod({
        name: 'terminal.list',
        permission: 'workspace',
        share: 'not-shared',
        params: null,
        handler: () => {
          listCalls.push(Date.now())
          return {
            terminals: [
              {
                handle: HANDLE,
                tabId: 'tab-1',
                leafId: 'leaf-1',
                ptyId: PTY_ID,
                incarnationId: INCARNATION,
                connected: true,
                writable: true
              }
            ]
          }
        }
      }),
      defineMethod({
        name: 'terminal.agentStatus',
        permission: 'workspace',
        share: 'not-shared',
        params: TerminalStatusParams,
        handler: (params) => {
          agentStatusCalls.push({
            terminal: params.terminal,
            expectedIncarnationId: params.expectedIncarnationId
          })
          return {
            agentStatus: { handle: params.terminal, isRunningAgent: true, status: 'idle' }
          }
        }
      }),
      // Synthetic downstream host NEVER refuses by live runtimeId: it unconditionally accepts
      // (term-1, inc-1) when approvalRefusal is null so only production relay checks can stop writes.
      defineMethod({
        name: 'terminal.send',
        permission: 'workspace',
        share: 'not-shared',
        params: TerminalSendParams,
        handler: (params) => {
          if (params.requireAgentStatus === 'sendable' && approvalRefusal) {
            return {
              send: {
                handle: params.terminal,
                accepted: false,
                bytesWritten: 0,
                refusedReason: approvalRefusal
              }
            }
          }
          const payload = typeof params.text === 'string' ? params.text : params.enter ? '\r' : ''
          terminalSends.push({
            terminal: params.terminal,
            payload,
            expectedIncarnationId: params.expectedIncarnationId,
            requireAgentStatus: params.requireAgentStatus,
            requireWriteSettlement: params.requireWriteSettlement
          })
          return {
            send: {
              handle: params.terminal,
              accepted: true,
              bytesWritten: payload.length,
              writeSettlement: WRITE_ACCEPTED
            }
          }
        }
      })
    ],
    enableWebSocket: true,
    wsPort: 0
  })
  await server.start()
  publishHostDescriptor(runtime.getRuntimeId(), { installationId: REAL_HOST_INSTALLATION_ID })
  cleanups.push(() => publishHostDescriptor(runtime.getRuntimeId(), null))
  cleanups.push(() => server.stop())
  const pairing = pair(server, 'runtime', `Windows->${label}`)
  return {
    server,
    runtimeId: runtime.getRuntimeId(),
    pairing,
    statusCalls,
    listCalls,
    agentStatusCalls,
    terminalSends,
    githubDetailsCalls,
    setApprovalRefusal: (next: 'approval-unseen' | 'permission' | null) => {
      approvalRefusal = next
    }
  }
}

async function startParentRelay(initialHost: Awaited<ReturnType<typeof startDownstreamWslHost>>) {
  let activeHost = initialHost
  const userDataPath = makeTempDir('orca-relayed-wsl-term-parent-')
  const failLocal = () => {
    throw new Error('Relayed terminal call must never run locally on parent desktop')
  }
  const createServer = async (wsPort: number, legacy = false) => {
    const runtime = new OrcaRuntimeService()
    const ServerClass = legacy ? LegacyParentRelayServer : OrcaRuntimeRpcServer
    const server = new ServerClass({
      runtime,
      userDataPath,
      methods: [
        ...STATUS_METHODS,
        ...PAIRING_METHODS,
        defineMethod({
          name: 'terminal.list',
          permission: 'workspace',
          share: 'not-shared',
          params: null,
          handler: failLocal
        }),
        defineMethod({
          name: 'terminal.agentStatus',
          permission: 'workspace',
          share: 'not-shared',
          params: TerminalStatusParams,
          handler: failLocal
        }),
        defineMethod({
          name: 'terminal.send',
          permission: 'workspace',
          share: 'not-shared',
          params: TerminalSendParams,
          handler: failLocal
        }),
        defineMethod({
          name: 'github.workItemDetails',
          permission: 'workspace',
          share: 'not-shared',
          params: GitHubDetailsParams,
          handler: failLocal
        })
      ],
      enableWebSocket: true,
      wsPort
    })
    await server.start()
    cleanups.push(() => server.stop())
    const hosts: MobileDesktopRelayHosts = {
      list: () => ({
        environments: [],
        statusByEnvironmentId: new Map(),
        sshTargetLabels: new Map(),
        sshConnectionStates: new Map()
      }),
      isOwnWslHost: async (environmentId) => environmentId === TARGET.hostEnvironmentId,
      resolve: async (environmentId) =>
        environmentId === TARGET.hostEnvironmentId
          ? { environmentId, fence: activeHost.pairing.endpoint, pairing: activeHost.pairing }
          : null,
      call: (host, method, params) => {
        if (host.environmentId !== TARGET.hostEnvironmentId) {
          throw new Error(`Unexpected relayed host: ${host.environmentId}`)
        }
        return sendRemoteRuntimeRequestOnOwnSocket(
          pairedRuntimeConnectionFromOffer(activeHost.pairing),
          method,
          params,
          5_000
        )
      },
      hostsBrowserPage: () => false,
      onEnvironmentRetired: () => () => {},
      onStatusChanged: () => () => {},
      watchChanges: () => ({ close: () => {}, current: () => true })
    }
    server.setMobileDesktopRelayHosts(hosts)
    return { server, runtime }
  }
  let currentParent = await createServer(0, false)

  const parentOffer = pair(currentParent.server, 'runtime', 'Laptop')
  const parentPort = Number(new URL(parentOffer.endpoint).port)
  const paired = pairedRuntimeConnectionFromOffer(parentOffer)
  parentRuntime.runtimeId = currentParent.runtime.getRuntimeId()
  parentRuntime.connection = paired
  const parentStatus = await sendRemoteRuntimeRequestOnOwnSocket(
    paired,
    'status.get',
    undefined,
    5_000
  )
  expect(parentStatus.ok).toBe(true)
  const capabilities = parentStatus.ok
    ? z.object({ capabilities: z.array(z.string()) }).parse(parentStatus.result).capabilities
    : []
  hostSnapshots.set(TARGET.pairedEnvironmentId, {
    verification: 'verified',
    status: { capabilities }
  })

  return {
    desktop: currentParent.server,
    parentCapabilities: capabilities,
    switchDownstreamHost: (nextHost: Awaited<ReturnType<typeof startDownstreamWslHost>>) => {
      activeHost = nextHost
    },
    restartParentServer: async (options: {
      legacy: boolean
      host: Awaited<ReturnType<typeof startDownstreamWslHost>>
    }) => {
      activeHost = options.host
      await currentParent.server.stop()
      currentParent = await createServer(parentPort, options.legacy)
      return currentParent.server
    }
  }
}

describe('relayed WSL guarded terminal final-hop runtime verification', () => {
  it('verifies same-socket runtimeId on parent relay, blocks R2 writes on PTY/incarnation reuse, and allows same-connection send', async () => {
    const r1 = await startDownstreamWslHost('r1')
    const r2 = await startDownstreamWslHost('r2')
    const { desktop, parentCapabilities, switchDownstreamHost } = await startParentRelay(r1)

    // Parent advertises the optional relay terminal-guard capability only to directly paired runtime sockets.
    expect(parentCapabilities).toContain(RUNTIME_CLIENT_RELAY_RUNTIME_CAPABILITY)
    expect(parentCapabilities).toContain(RELAY_TERMINAL_GUARD_CAPABILITY)
    const phone = await connectPhone(desktop, 'Phone', cleanups, { scope: 'mobile' })
    phone.send('phone-status', 'status.get', undefined, null)
    const phoneStatus = await phone.next('phone-status')
    const phoneCaps = z.object({ capabilities: z.array(z.string()) }).parse(phoneStatus.result)
    expect(phoneCaps.capabilities).not.toContain(RELAY_TERMINAL_GUARD_CAPABILITY)

    // Prime cached runtimeId = R1 through normal status.get.
    const initialStatus = await callRelayedWslHost(appUserData, TARGET, { method: 'status.get' })
    expect(initialStatus.ok).toBe(true)
    expect(relayedWslHostRuntimeId(TARGET)).toBe(r1.runtimeId)

    // Normal same-connection guarded flow (list -> agentStatus -> paste -> Enter) succeeds on R1.
    const listed = await callRelayedWslHost(appUserData, TARGET, {
      method: 'terminal.list',
      expectedEnvironmentRuntimeId: r1.runtimeId
    })
    expect(listed.ok).toBe(true)
    const ready = await callGuardedAgentStatus(r1.runtimeId)
    expect(ready.ok).toBe(true)
    const pasteOk = await callGuardedTerminalSend({ text: 'hello-same-conn' }, r1.runtimeId)
    expect(pasteOk).toMatchObject({ ok: true, _meta: { runtimeId: r1.runtimeId } })
    const enterOk = await callGuardedTerminalSend({ enter: true }, r1.runtimeId)
    expect(enterOk).toMatchObject({ ok: true, _meta: { runtimeId: r1.runtimeId } })
    expect(r1.terminalSends.map((entry) => entry.payload)).toEqual(['hello-same-conn', '\r'])
    expect(r1.terminalSends[0]?.requireAgentStatus).toBe('sendable')

    // Existing approval guard refusal passes through verbatim with zero writes.
    r1.setApprovalRefusal('approval-unseen')
    const approvalRefused = await callGuardedTerminalSend(
      { text: 'blocked-by-approval' },
      r1.runtimeId
    )
    expect(approvalRefused).toMatchObject({
      ok: true,
      result: { send: { accepted: false, bytesWritten: 0, refusedReason: 'approval-unseen' } }
    })
    r1.setApprovalRefusal(null)

    // Paste lands on R1, then R1 stops and parent reconnects to R2 which reuses (term-1, pty-1, inc-1).
    r1.terminalSends.length = 0
    const pasteBeforeSwap = await callGuardedTerminalSend({ text: 'pasted-on-r1' }, r1.runtimeId)
    expect(pasteBeforeSwap.ok).toBe(true)
    expect(r1.terminalSends.map((entry) => entry.payload)).toEqual(['pasted-on-r1'])

    // Cached last-seen runtime on client Main is STILL R1 while downstream switches to R2.
    switchDownstreamHost(r2)
    await r1.server.stop()
    // Wait for the parent relay to observe R1's socket close so the next call opens a new link to R2.
    await vi.waitFor(() => {
      expect(desktop['mobileDesktopRelay']?.['links'].size).toBe(0)
    })
    expect(relayedWslHostRuntimeId(TARGET)).toBe(r1.runtimeId)

    // Guarded Enter aimed at R1 opens a new downstream socket to R2; same-socket status.get detects R2 !== R1.
    const enterAfterSwap = await callGuardedTerminalSend({ enter: true }, r1.runtimeId)
    expect(enterAfterSwap).toMatchObject({
      ok: false,
      error: { code: 'runtime_environment_changed' },
      _meta: { runtimeId: r2.runtimeId }
    })
    // Proof that parent really connected to R2 and checked live status.get, yet forwarded zero writes.
    expect(r2.statusCalls.length).toBeGreaterThan(0)
    expect(r2.terminalSends).toEqual([])
    // Post-paste state remains unconfirmed (only paste landed on R1; Enter never ran on R1 or R2).
    expect(r1.terminalSends.map((entry) => entry.payload)).toEqual(['pasted-on-r1'])
    expect(relayedWslHostRuntimeId(TARGET)).toBe(r2.runtimeId)

    // Stale follow-up attempt expecting R1 is refused immediately with zero writes on R2.
    const staleRetry = await callGuardedTerminalSend({ enter: true }, r1.runtimeId)
    expect(staleRetry).toMatchObject({
      ok: false,
      error: { code: 'runtime_environment_changed' }
    })
    expect(r2.terminalSends).toEqual([])
  })

  it('refuses guarded terminal calls when downstream WSL lacks terminal.send-incarnation-guard.v1 while keeping unfenced and legacy list working', async () => {
    const oldWsl = await startDownstreamWslHost('old-wsl', { includeIncarnationGuard: false })
    await startParentRelay(oldWsl)

    const status = await callRelayedWslHost(appUserData, TARGET, { method: 'status.get' })
    expect(status.ok).toBe(true)
    expect(relayedWslHostRuntimeId(TARGET)).toBe(oldWsl.runtimeId)

    const guardedStatus = await callGuardedAgentStatus(oldWsl.runtimeId)
    expect(guardedStatus).toMatchObject({
      ok: false,
      error: { code: 'runtime_compat_block' },
      _meta: { runtimeId: oldWsl.runtimeId }
    })

    const guardedSend = await callGuardedTerminalSend({ text: 'must-not-write' }, oldWsl.runtimeId)
    expect(guardedSend).toMatchObject({
      ok: false,
      error: { code: 'runtime_compat_block' },
      _meta: { runtimeId: oldWsl.runtimeId }
    })
    expect(oldWsl.agentStatusCalls).toEqual([])
    expect(oldWsl.terminalSends).toEqual([])

    // Same-window listing and unfenced typing/send stay usable on older WSL hosts.
    const legacyList = await callRelayedWslHost(appUserData, TARGET, {
      method: 'terminal.list',
      expectedEnvironmentRuntimeId: oldWsl.runtimeId
    })
    expect(legacyList.ok).toBe(true)
    const unfencedSend = await callRelayedWslHost(appUserData, TARGET, {
      method: 'terminal.send',
      params: { terminal: HANDLE, text: 'plain-typing' }
    })
    expect(unfencedSend.ok).toBe(true)
    expect(oldWsl.terminalSends.map((entry) => entry.payload)).toEqual(['plain-typing'])
  })

  it('refuses guarded terminal calls before first write when parent relay lacks runtime.client-relay-terminal-guard.v1 while preserving unfenced and same-window list', async () => {
    const r1 = await startDownstreamWslHost('r1-old-parent')
    await startParentRelay(r1)

    // Simulate an older parent desktop advertising only runtime.client-relay.v1.
    hostSnapshots.set(TARGET.pairedEnvironmentId, {
      verification: 'verified',
      status: { capabilities: [RUNTIME_CLIENT_RELAY_RUNTIME_CAPABILITY] }
    })
    const status = await callRelayedWslHost(appUserData, TARGET, { method: 'status.get' })
    expect(status.ok).toBe(true)
    expect(relayedWslHostRuntimeId(TARGET)).toBe(r1.runtimeId)
    const statusCountAfterPrime = r1.statusCalls.length

    const guardedStatus = await callGuardedAgentStatus(r1.runtimeId)
    expect(guardedStatus).toMatchObject({
      ok: false,
      error: { code: 'runtime_compat_block' }
    })

    const guardedSend = await callGuardedTerminalSend(
      { text: 'must-not-reach-old-parent' },
      r1.runtimeId
    )
    expect(guardedSend).toMatchObject({
      ok: false,
      error: { code: 'runtime_compat_block' }
    })
    // Refused locally in client Main before touching the parent or downstream socket.
    expect(r1.statusCalls.length).toBe(statusCountAfterPrime)
    expect(r1.agentStatusCalls).toEqual([])
    expect(r1.terminalSends).toEqual([])

    // Normal same-window list and unfenced send still work through the old parent relay.
    const legacyList = await callRelayedWslHost(appUserData, TARGET, {
      method: 'terminal.list',
      expectedEnvironmentRuntimeId: r1.runtimeId
    })
    expect(legacyList.ok).toBe(true)
    const unfencedSend = await callRelayedWslHost(appUserData, TARGET, {
      method: 'terminal.send',
      params: { terminal: HANDLE, text: 'legacy-same-window' }
    })
    expect(unfencedSend.ok).toBe(true)
    expect(r1.terminalSends.map((entry) => entry.payload)).toEqual(['legacy-same-window'])
  })

  it('refuses unpinned or malformed guarded terminal frames on both client Main and parent relay, and strips expectedRelayedRuntimeId downstream', async () => {
    const r1 = await startDownstreamWslHost('r1-defense')
    const { desktop } = await startParentRelay(r1)

    const status = await callRelayedWslHost(appUserData, TARGET, { method: 'status.get' })
    expect(status.ok).toBe(true)

    // Client Main refuses guarded expectedIncarnationId call without expectedEnvironmentRuntimeId.
    const unpinnedClient = await callRelayedWslHost(appUserData, TARGET, {
      method: 'terminal.send',
      params: { terminal: HANDLE, text: 'unpinned', expectedIncarnationId: INCARNATION }
    })
    expect(unpinnedClient).toMatchObject({
      ok: false,
      error: { code: 'runtime_environment_changed' }
    })

    // Parent relay refuses an unpinned guarded call or malformed expectedRelayedRuntimeId directly.
    const runtimeClient = await connectPhone(desktop, 'DesktopClient', cleanups, {
      scope: 'runtime'
    })
    const executionHost = relayedWslExecutionHost(TARGET)
    runtimeClient.send(
      'unpinned-direct',
      'terminal.send',
      { terminal: HANDLE, text: 'direct-unpinned', expectedIncarnationId: INCARNATION },
      executionHost
    )
    expect(await runtimeClient.next('unpinned-direct')).toMatchObject({
      ok: false,
      error: { code: 'runtime_environment_changed' }
    })

    runtimeClient.send(
      'malformed-empty',
      'terminal.send',
      { terminal: HANDLE, text: 'bad-pin', expectedIncarnationId: INCARNATION },
      executionHost,
      undefined,
      undefined,
      { expectedRelayedRuntimeId: '   ' }
    )
    expect(await runtimeClient.next('malformed-empty')).toMatchObject({
      ok: false,
      error: { code: 'invalid_argument' }
    })
    expect(r1.terminalSends).toEqual([])

    // Downstream rewrite strips expectedRelayedRuntimeId alongside deviceToken and executionHost.
    const rewritten = JSON.parse(
      rewriteRelayedPhoneRequest(
        JSON.stringify({
          id: 'r1',
          deviceToken: 'tok-desktop',
          executionHost,
          expectedRelayedRuntimeId: r1.runtimeId,
          method: 'terminal.send',
          params: { terminal: HANDLE, enter: true, expectedIncarnationId: INCARNATION }
        }),
        'tok-desktop',
        'tok-host'
      )
    )
    expect(rewritten).toEqual({
      id: 'r1',
      method: 'terminal.send',
      params: { terminal: HANDLE, enter: true, expectedIncarnationId: INCARNATION }
    })
  })

  it('proves parent capability on the live forwarding socketGeneration, blocks stale-snapshot reconnect to an older parent, and rejects mid-send socket changes', async () => {
    const r1 = await startDownstreamWslHost('r1-parent-reconnect')
    const r2 = await startDownstreamWslHost('r2-parent-reconnect')
    const { restartParentServer } = await startParentRelay(r1)

    expect((await callRelayedWslHost(appUserData, TARGET, { method: 'status.get' })).ok).toBe(true)
    const paste = await callGuardedTerminalSend(
      { text: 'pasted-before-parent-downgrade' },
      r1.runtimeId
    )
    expect(paste.ok).toBe(true)
    expect(r1.terminalSends.map((entry) => entry.payload)).toEqual([
      'pasted-before-parent-downgrade'
    ])

    const forwardingConnection = relayedWslHostConnection(
      TARGET.pairedEnvironmentId,
      parentRuntime.connection!
    )
    const generationOnNewParent = forwardingConnection.socketGeneration.peek()

    // Keep the status snapshot claiming RELAY_TERMINAL_GUARD_CAPABILITY while replacing the real
    // parent on the same port with a legacy relay pointing to R2 (which reuses term-1/inc-1).
    await restartParentServer({ legacy: true, host: r2 })
    await vi.waitFor(() => {
      expect(forwardingConnection.socketGeneration.peek()).not.toBe(generationOnNewParent)
    })

    // Client Main re-probes status.get on the new socketGeneration, sees the legacy parent lacks
    // RELAY_TERMINAL_GUARD_CAPABILITY, and refuses before writing (R2 gets zero writes).
    const enterOnLegacyParent = await callGuardedTerminalSend({ enter: true }, r1.runtimeId)
    expect(enterOnLegacyParent).toMatchObject({
      ok: false,
      error: { code: 'runtime_compat_block' }
    })
    expect(r2.terminalSends).toEqual([])

    // Unfenced input still flows through the legacy parent connection.
    const unfenced = await callRelayedWslHost(appUserData, TARGET, {
      method: 'terminal.send',
      params: { terminal: HANDLE, text: 'unfenced-via-legacy-parent' }
    })
    expect(unfenced.ok).toBe(true)
    expect(r2.terminalSends.map((entry) => entry.payload)).toEqual(['unfenced-via-legacy-parent'])
    r2.terminalSends.length = 0

    // Reconnecting back to a real parent with RELAY_TERMINAL_GUARD_CAPABILITY proves the new
    // socketGeneration and lets guarded sends aimed at R2 succeed on that same verified connection.
    const generationOnLegacyParent = forwardingConnection.socketGeneration.peek()
    await restartParentServer({ legacy: false, host: r2 })
    await vi.waitFor(() => {
      expect(forwardingConnection.socketGeneration.peek()).not.toBe(generationOnLegacyParent)
    })
    expect((await callRelayedWslHost(appUserData, TARGET, { method: 'status.get' })).ok).toBe(true)
    expect(relayedWslHostRuntimeId(TARGET)).toBe(r2.runtimeId)
    const okOnNewParent = await callGuardedTerminalSend(
      { text: 'ok-on-verified-parent' },
      r2.runtimeId
    )
    expect(okOnNewParent).toMatchObject({ ok: true, _meta: { runtimeId: r2.runtimeId } })
    expect(r2.terminalSends.map((entry) => entry.payload)).toEqual(['ok-on-verified-parent'])

    // If socketGeneration advances between proof and beforeSend, beforeSend refuses before write.
    const guard = await prepareRelayedWslTerminalGuard(
      TARGET,
      { runtimeId: parentRuntime.runtimeId },
      forwardingConnection,
      {
        method: 'terminal.send',
        params: { terminal: HANDLE, enter: true, expectedIncarnationId: INCARNATION },
        expectedEnvironmentRuntimeId: r2.runtimeId
      },
      5_000
    )
    expect(guard.ok).toBe(true)
    forwardingConnection.socketGeneration.begin()
    expect(() => {
      if (guard.ok) {
        guard.beforeSend?.()
      }
    }).toThrow(RemoteRuntimeClientError)
  })

  it('does not let expectedRelayedRuntimeId short-circuit non-terminal preflight checks such as GitHub authority', async () => {
    const r1 = await startDownstreamWslHost('r1-github-preflight')
    const { desktop } = await startParentRelay(r1)
    const runtimeClient = await connectPhone(desktop, 'DesktopClient', cleanups, {
      scope: 'runtime'
    })
    const executionHost = relayedWslExecutionHost(TARGET)

    // Matching expectedRelayedRuntimeId must NOT bypass verifyRelayedGitHubAuthority.
    runtimeClient.send(
      'gh-mismatched-source',
      'github.workItemDetails',
      { ownerRepo: { owner: 'acme', repo: 'orca' } },
      executionHost,
      { sourceId: 'wrong-installation-id', runtimeId: r1.runtimeId },
      undefined,
      { expectedRelayedRuntimeId: r1.runtimeId }
    )
    expect(await runtimeClient.next('gh-mismatched-source')).toMatchObject({
      ok: false,
      error: { code: 'runtime_source_mismatch' }
    })
    expect(r1.githubDetailsCalls).toEqual([])

    // Valid GitHub authority succeeds even if an extraneous expectedRelayedRuntimeId is present.
    runtimeClient.send(
      'gh-valid-source',
      'github.workItemDetails',
      { ownerRepo: { owner: 'acme', repo: 'orca' } },
      executionHost,
      { sourceId: REAL_HOST_INSTALLATION_ID, runtimeId: r1.runtimeId },
      undefined,
      { expectedRelayedRuntimeId: 'unrelated-runtime-id' }
    )
    expect(await runtimeClient.next('gh-valid-source')).toMatchObject({
      ok: true,
      result: { ownerRepo: { owner: 'acme', repo: 'orca' } }
    })
    expect(r1.githubDetailsCalls).toEqual(['acme/orca'])
  })
})
