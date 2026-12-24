// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { toRuntimeExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import {
  runtimeEnvironmentStatusFromSnapshot,
  type RuntimeEnvironmentStatus,
  type RuntimeHostStatusSnapshot
} from '../../../../../../shared/remote-runtime/host-status/runtime-host-status'
import {
  MIN_COMPATIBLE_RUNTIME_CLIENT_VERSION,
  RUNTIME_PROTOCOL_VERSION,
  type RuntimeCapability
} from '../../../../../../shared/remote-runtime/protocol/protocol-version'
import { toRelayedWslHostEnvironmentId } from '../../../../../../shared/remote-runtime/relay/relayed-wsl-host-id'
import { toRemoteRuntimePtyId } from '../../../../../../shared/remote-runtime/remote-runtime-pty-id'
import type { RuntimeStatus } from '../../../../../../shared/remote-runtime/session-graph/runtime-session-contracts'
import type { Repo } from '../../../../../../shared/repository/repo-types'
import { wrapTerminalBracketedPasteText } from '../../../../../../shared/terminal/input/terminal-bracketed-paste-text'
import {
  WRITE_ACCEPTED,
  writeUnverifiable,
  type WriteSettlement
} from '../../../../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import { TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY } from '../../../../../../shared/terminal/runtime-policy/terminal-runtime-capabilities'
import { selectSendIncarnationGuardEnvironmentIds } from '@/runtime/hosts/capabilities/send-approval-guard-hosts'
import {
  clearRuntimeCompatibilityCache,
  markRuntimeEnvironmentCompatible
} from '@/runtime/rpc/compatibility/runtime-compatibility-cache'
import { replaceRuntimeEnvironmentRevisions } from '@/runtime/rpc/environment-revisions/runtime-environment-revision'
import { useAppStore } from '@/store/index'
import { sendNotesToActiveAgentSession } from './active-agent-note-send'
import { sendPromptWithGuardedPasteAndEnter } from './active-agent-note-send-delivery'
import { classifyActiveAgentNotesSendOutcome } from './active-agent-note-send-result'

const ENV_ID = 'env-remote'
const PAIRED_MACHINE_ID = 'win-paired'
const RELAYED_WSL_ID = toRelayedWslHostEnvironmentId({
  pairedEnvironmentId: PAIRED_MACHINE_ID,
  hostEnvironmentId: 'wsl:Ubuntu'
})
const WORKTREE_ID = 'repo-1::wt-1'
const TAB_ID = 'tab-1'
const LEAF_ID = 'leaf-1'
const HANDLE = 'term-1'
const INCARNATION = 'inc-1'

const initialStoreState = useAppStore.getState()

function makeStatus(runtimeId: string, capabilities: readonly RuntimeCapability[]): RuntimeStatus {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: compatibility and host-binding checks inspect only version, runtimeId and capabilities.
  return {
    runtimeId,
    runtimeProtocolVersion: RUNTIME_PROTOCOL_VERSION,
    minCompatibleRuntimeClientVersion: MIN_COMPATIBLE_RUNTIME_CLIENT_VERSION,
    capabilities: [...capabilities]
  } as RuntimeStatus
}

function makeSnapshot(
  environmentId: string,
  pairingRevision: number,
  verification: RuntimeHostStatusSnapshot['verification'],
  status: RuntimeStatus | null,
  retired?: true
): RuntimeHostStatusSnapshot {
  return {
    environmentId,
    pairingRevision,
    sequence: 1,
    checkedAt: 100,
    status,
    verification,
    transport: verification === 'verified' ? 'ready' : 'disconnected',
    ...(retired ? { retired } : {})
  }
}

function seedWorktreeOwner(
  environmentId: string,
  statuses: ReadonlyMap<string, RuntimeEnvironmentStatus>
): void {
  const hostId = toRuntimeExecutionHostId(environmentId)
  const repo: Repo = {
    id: 'repo-1',
    path: '/repos/repo-1',
    displayName: 'repo-1',
    badgeColor: '#000000',
    addedAt: 0,
    executionHostId: hostId
  }
  useAppStore.setState({
    repos: [repo],
    worktreesByRepo: {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: owner resolution reads only worktree id, repoId and hostId.
      'repo-1': [
        { id: WORKTREE_ID, repoId: 'repo-1', hostId, runtimeOwnerEnvironmentId: environmentId }
      ] as (typeof initialStoreState.worktreesByRepo)[string]
    },
    tabsByWorktree: {},
    terminalLayoutsByTabId: {},
    runtimeStatusByEnvironmentId: new Map(statuses)
  })
}

type SimulatedCall = {
  selector: string
  method: string
  params?: Record<string, unknown>
  expectedEnvironmentPairingRevision?: number
  expectedEnvironmentRuntimeId?: string
}

type SimulatedSendOutcome = {
  accepted: boolean
  writeSettlement?: WriteSettlement
}

function installHostSimulator(config: {
  environmentId: string
  pairingRevision: number
  runtimeId: string
  capabilities: readonly RuntimeCapability[]
  onTerminalSend?: (
    params: Record<string, unknown>,
    sim: {
      setHost: (next: {
        runtimeId?: string
        pairingRevision?: number
        capabilities?: readonly RuntimeCapability[]
      }) => void
    }
  ) => SimulatedSendOutcome
}) {
  let current = {
    pairingRevision: config.pairingRevision,
    runtimeId: config.runtimeId,
    capabilities: config.capabilities
  }
  const calls: SimulatedCall[] = []
  const writesByRuntimeId = new Map<string, string[]>()
  const setHost = (next: {
    runtimeId?: string
    pairingRevision?: number
    capabilities?: readonly RuntimeCapability[]
  }): void => {
    current = {
      pairingRevision: next.pairingRevision ?? current.pairingRevision,
      runtimeId: next.runtimeId ?? current.runtimeId,
      capabilities: next.capabilities ?? current.capabilities
    }
  }
  const changed = (method: string) => ({
    id: method,
    ok: false as const,
    error: { code: 'runtime_environment_changed', message: 'Runtime environment identity changed' },
    _meta: { runtimeId: current.runtimeId }
  })
  vi.stubGlobal('api', {
    runtimeEnvironments: {
      call: async (req: SimulatedCall) => {
        calls.push(req)
        if (
          req.expectedEnvironmentPairingRevision !== undefined &&
          req.expectedEnvironmentPairingRevision !== current.pairingRevision
        ) {
          return changed(req.method)
        }
        if (
          req.expectedEnvironmentRuntimeId !== undefined &&
          req.expectedEnvironmentRuntimeId !== current.runtimeId
        ) {
          return changed(req.method)
        }
        if (req.method === 'status.get') {
          return {
            id: 'status.get',
            ok: true,
            result: makeStatus(current.runtimeId, current.capabilities),
            _meta: { runtimeId: current.runtimeId }
          }
        }
        if (req.method === 'terminal.list') {
          return {
            id: 'terminal.list',
            ok: true,
            result: {
              terminals: [
                {
                  handle: HANDLE,
                  tabId: TAB_ID,
                  leafId: LEAF_ID,
                  ptyId: 'pty-remote-1',
                  incarnationId: INCARNATION,
                  connected: true,
                  writable: true
                }
              ]
            },
            _meta: { runtimeId: current.runtimeId }
          }
        }
        if (req.method === 'terminal.agentStatus') {
          return {
            id: 'terminal.agentStatus',
            ok: true,
            result: { agentStatus: { handle: HANDLE, isRunningAgent: true, status: 'idle' } },
            _meta: { runtimeId: current.runtimeId }
          }
        }
        if (req.method === 'terminal.send') {
          const params = req.params ?? {}
          const payload = typeof params.text === 'string' ? params.text : params.enter ? '\r' : ''
          const runtimeAtSend = current.runtimeId
          const outcome = config.onTerminalSend
            ? config.onTerminalSend(params, { setHost })
            : { accepted: true, writeSettlement: WRITE_ACCEPTED }
          if (outcome.accepted) {
            const list = writesByRuntimeId.get(runtimeAtSend) ?? []
            list.push(payload)
            writesByRuntimeId.set(runtimeAtSend, list)
          }
          return {
            id: 'terminal.send',
            ok: true,
            result: {
              send: {
                handle: HANDLE,
                accepted: outcome.accepted,
                bytesWritten: outcome.accepted ? payload.length : 0,
                ...(outcome.writeSettlement ? { writeSettlement: outcome.writeSettlement } : {})
              }
            },
            _meta: { runtimeId: runtimeAtSend }
          }
        }
        throw new Error(`Unexpected RPC method: ${req.method}`)
      }
    }
  })
  return { calls, writesByRuntimeId, setHost }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  replaceRuntimeEnvironmentRevisions([])
  clearRuntimeCompatibilityCache()
  useAppStore.setState({
    repos: initialStoreState.repos,
    worktreesByRepo: initialStoreState.worktreesByRepo,
    tabsByWorktree: initialStoreState.tabsByWorktree,
    terminalLayoutsByTabId: initialStoreState.terminalLayoutsByTabId,
    runtimeStatusByEnvironmentId: initialStoreState.runtimeStatusByEnvironmentId
  })
})

describe('guarded note send host binding and write settlement', () => {
  it('ignores stale capability caches and unverified snapshots, refusing old hosts with zero writes', async () => {
    const staleCapStatus = makeStatus('rt-stale', [
      TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY
    ])
    const checkingEntry = runtimeEnvironmentStatusFromSnapshot(
      makeSnapshot(ENV_ID, 5, 'checking', staleCapStatus)
    )
    const retiredEntry = runtimeEnvironmentStatusFromSnapshot(
      makeSnapshot(ENV_ID, 5, 'verified', staleCapStatus, true)
    )
    expect(
      selectSendIncarnationGuardEnvironmentIds(new Map([[ENV_ID, checkingEntry]])).has(ENV_ID)
    ).toBe(false)
    expect(
      selectSendIncarnationGuardEnvironmentIds(new Map([[ENV_ID, retiredEntry]])).has(ENV_ID)
    ).toBe(false)

    replaceRuntimeEnvironmentRevisions([{ id: ENV_ID, createdAt: 1, pairingRevision: 5 }])
    markRuntimeEnvironmentCompatible(ENV_ID, staleCapStatus)
    seedWorktreeOwner(ENV_ID, new Map([[ENV_ID, checkingEntry]]))
    const sim = installHostSimulator({
      environmentId: ENV_ID,
      pairingRevision: 5,
      runtimeId: 'rt-old',
      capabilities: []
    })

    const result = await sendNotesToActiveAgentSession({
      worktreeId: WORKTREE_ID,
      prompt: 'review note',
      noteTarget: { tabId: TAB_ID, leafId: LEAF_ID },
      expectedInstance: {
        handle: HANDLE,
        incarnationId: INCARNATION,
        ptyId: toRemoteRuntimePtyId(HANDLE, ENV_ID)
      },
      // Stale capability set claims support even though live host is rt-old without the guard.
      incarnationGuardEnvironmentIds: new Set([ENV_ID])
    })
    expect(result).toEqual({
      status: 'host-update-required',
      code: 'host-send-incarnation-guard-missing'
    })
    expect(classifyActiveAgentNotesSendOutcome(result)).toEqual({ kind: 'not-executed' })
    expect(sim.writesByRuntimeId.size).toBe(0)
    expect(sim.calls.map((c) => c.method)).toEqual(['status.get'])

    // Verified current status without capability refuses immediately without trusting stale capability set.
    sim.calls.length = 0
    clearRuntimeCompatibilityCache(ENV_ID)
    const verifiedOldEntry = runtimeEnvironmentStatusFromSnapshot(
      makeSnapshot(ENV_ID, 5, 'verified', makeStatus('rt-old', []))
    )
    seedWorktreeOwner(ENV_ID, new Map([[ENV_ID, verifiedOldEntry]]))
    const immediateRefusal = await sendNotesToActiveAgentSession({
      worktreeId: WORKTREE_ID,
      prompt: 'review note',
      noteTarget: { tabId: TAB_ID, leafId: LEAF_ID },
      expectedInstance: { handle: HANDLE, incarnationId: INCARNATION },
      incarnationGuardEnvironmentIds: new Set([ENV_ID])
    })
    expect(immediateRefusal).toEqual({
      status: 'host-update-required',
      code: 'host-send-incarnation-guard-missing'
    })
    expect(sim.calls).toEqual([])
    expect(sim.writesByRuntimeId.size).toBe(0)
  })

  it('pins one runtimeId and pairingRevision across all 5 RPCs and blocks post-paste swap on direct and relayed WSL hosts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const rt1Status = makeStatus('rt-1', [TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY])
    const verifiedDirect = runtimeEnvironmentStatusFromSnapshot(
      makeSnapshot(ENV_ID, 5, 'verified', rt1Status)
    )
    expect(
      selectSendIncarnationGuardEnvironmentIds(new Map([[ENV_ID, verifiedDirect]])).has(ENV_ID)
    ).toBe(true)

    replaceRuntimeEnvironmentRevisions([{ id: ENV_ID, createdAt: 1, pairingRevision: 5 }])
    seedWorktreeOwner(ENV_ID, new Map([[ENV_ID, verifiedDirect]]))
    const directSim = installHostSimulator({
      environmentId: ENV_ID,
      pairingRevision: 5,
      runtimeId: 'rt-1',
      capabilities: [TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY],
      onTerminalSend: (params, { setHost }) => {
        if (typeof params.text === 'string') {
          setHost({ runtimeId: 'rt-2' })
        }
        return { accepted: true, writeSettlement: WRITE_ACCEPTED }
      }
    })

    const directPending = sendNotesToActiveAgentSession({
      worktreeId: WORKTREE_ID,
      prompt: 'cross-window note',
      noteTarget: { tabId: TAB_ID, leafId: LEAF_ID },
      expectedInstance: {
        handle: HANDLE,
        incarnationId: INCARNATION,
        ptyId: toRemoteRuntimePtyId(HANDLE, ENV_ID)
      },
      incarnationGuardEnvironmentIds: new Set([ENV_ID])
    })
    await vi.advanceTimersByTimeAsync(1_000)
    const directResult = await directPending
    expect(directResult.status).toBe('partial-submit-failed')
    expect(classifyActiveAgentNotesSendOutcome(directResult)).toEqual({
      kind: 'unknown',
      stage: 'pasted'
    })
    expect(directSim.writesByRuntimeId.get('rt-1')).toEqual([
      wrapTerminalBracketedPasteText('cross-window note')
    ])
    expect(directSim.writesByRuntimeId.get('rt-2') ?? []).toEqual([])
    for (const call of directSim.calls) {
      expect(call.expectedEnvironmentRuntimeId).toBe('rt-1')
      expect(call.expectedEnvironmentPairingRevision).toBe(5)
    }

    // Relayed WSL host: runtime swap after paste must not implicitly retry Enter onto wsl-rt-2.
    replaceRuntimeEnvironmentRevisions([
      { id: PAIRED_MACHINE_ID, createdAt: 1, pairingRevision: 7 }
    ])
    const wslStatus = makeStatus('wsl-rt-1', [TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY])
    seedWorktreeOwner(
      RELAYED_WSL_ID,
      new Map([
        [RELAYED_WSL_ID, { status: wslStatus, checkedAt: 100 }],
        [
          PAIRED_MACHINE_ID,
          runtimeEnvironmentStatusFromSnapshot(
            makeSnapshot(PAIRED_MACHINE_ID, 7, 'verified', makeStatus('win-rt', []))
          )
        ]
      ])
    )
    const relayedSim = installHostSimulator({
      environmentId: RELAYED_WSL_ID,
      pairingRevision: 7,
      runtimeId: 'wsl-rt-1',
      capabilities: [TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY],
      onTerminalSend: (params, { setHost }) => {
        if (typeof params.text === 'string') {
          setHost({ runtimeId: 'wsl-rt-2' })
        }
        return { accepted: true, writeSettlement: WRITE_ACCEPTED }
      }
    })

    const relayedPending = sendNotesToActiveAgentSession({
      worktreeId: WORKTREE_ID,
      prompt: 'relayed wsl note',
      noteTarget: { tabId: TAB_ID, leafId: LEAF_ID },
      expectedInstance: {
        handle: HANDLE,
        incarnationId: INCARNATION,
        ptyId: toRemoteRuntimePtyId(HANDLE, RELAYED_WSL_ID)
      },
      incarnationGuardEnvironmentIds: new Set([RELAYED_WSL_ID])
    })
    await vi.advanceTimersByTimeAsync(1_000)
    const relayedResult = await relayedPending
    expect(relayedResult.status).toBe('partial-submit-failed')
    expect(classifyActiveAgentNotesSendOutcome(relayedResult)).toEqual({
      kind: 'unknown',
      stage: 'pasted'
    })
    expect(relayedSim.writesByRuntimeId.get('wsl-rt-1')).toEqual([
      wrapTerminalBracketedPasteText('relayed wsl note')
    ])
    expect(relayedSim.writesByRuntimeId.get('wsl-rt-2') ?? []).toEqual([])
    const terminalSends = relayedSim.calls.filter((c) => c.method === 'terminal.send')
    expect(terminalSends).toHaveLength(1)
    expect(terminalSends[0].expectedEnvironmentPairingRevision).toBe(7)
    expect(terminalSends[0].expectedEnvironmentRuntimeId).toBe('wsl-rt-1')

    // Re-pairing the relayed parent machine after paste refuses before dispatch via beforeSend.
    replaceRuntimeEnvironmentRevisions([
      { id: PAIRED_MACHINE_ID, createdAt: 1, pairingRevision: 7 }
    ])
    clearRuntimeCompatibilityCache()
    const repairSim = installHostSimulator({
      environmentId: RELAYED_WSL_ID,
      pairingRevision: 7,
      runtimeId: 'wsl-rt-1',
      capabilities: [TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY],
      onTerminalSend: (params) => {
        if (typeof params.text === 'string') {
          replaceRuntimeEnvironmentRevisions([
            { id: PAIRED_MACHINE_ID, createdAt: 1, pairingRevision: 8 }
          ])
        }
        return { accepted: true, writeSettlement: WRITE_ACCEPTED }
      }
    })
    const repairPending = sendNotesToActiveAgentSession({
      worktreeId: WORKTREE_ID,
      prompt: 'repaired parent note',
      noteTarget: { tabId: TAB_ID, leafId: LEAF_ID },
      expectedInstance: { handle: HANDLE, incarnationId: INCARNATION },
      incarnationGuardEnvironmentIds: new Set([RELAYED_WSL_ID])
    })
    await vi.advanceTimersByTimeAsync(1_000)
    const repairResult = await repairPending
    expect(repairResult.status).toBe('partial-submit-failed')
    expect(repairSim.calls.filter((c) => c.method === 'terminal.send')).toHaveLength(1)
  })

  it('requires real WriteSettlement on guarded paste and Enter while keeping unfenced legacy sends working', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    replaceRuntimeEnvironmentRevisions([{ id: ENV_ID, createdAt: 1, pairingRevision: 5 }])
    const verified = runtimeEnvironmentStatusFromSnapshot(
      makeSnapshot(
        ENV_ID,
        5,
        'verified',
        makeStatus('rt-1', [TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY])
      )
    )
    seedWorktreeOwner(ENV_ID, new Map([[ENV_ID, verified]]))

    let nextPaste: SimulatedSendOutcome = { accepted: true }
    let nextEnter: SimulatedSendOutcome = { accepted: true, writeSettlement: WRITE_ACCEPTED }
    const sim = installHostSimulator({
      environmentId: ENV_ID,
      pairingRevision: 5,
      runtimeId: 'rt-1',
      capabilities: [TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY],
      onTerminalSend: (params) => (typeof params.text === 'string' ? nextPaste : nextEnter)
    })

    const sendGuarded = (prompt: string) =>
      sendPromptWithGuardedPasteAndEnter(
        { kind: 'environment', environmentId: ENV_ID },
        { handle: HANDLE },
        prompt,
        {
          allowLegacyFallback: false,
          expectedIncarnationId: INCARNATION,
          incarnationGuardEnvironmentIds: new Set([ENV_ID])
        }
      )

    // Bare accepted:true without writeSettlement is not confirmed; Enter must not be sent.
    const barePasteResult = await sendGuarded('bare accepted paste')
    expect(barePasteResult).toEqual({
      status: 'partial-submit-failed',
      code: 'runtime-unverifiable'
    })
    expect(classifyActiveAgentNotesSendOutcome(barePasteResult)).toEqual({
      kind: 'unknown',
      stage: 'pasted'
    })
    expect(sim.calls.filter((c) => c.method === 'terminal.send')).toHaveLength(1)
    expect(sim.calls.find((c) => c.method === 'terminal.send')?.params).toMatchObject({
      expectedIncarnationId: INCARNATION,
      requireWriteSettlement: true
    })

    // First-chunk unverifiable paste stops before Enter.
    nextPaste = {
      accepted: false,
      writeSettlement: writeUnverifiable('provider_threw_after_handoff', true)
    }
    expect(await sendGuarded('unverifiable paste')).toEqual({
      status: 'partial-submit-failed',
      code: 'runtime-unverifiable'
    })

    // Settled paste + lost Enter ack classifies as unknown/submitted.
    nextPaste = { accepted: true, writeSettlement: WRITE_ACCEPTED }
    nextEnter = {
      accepted: false,
      writeSettlement: writeUnverifiable('transport_settlement_lost', true)
    }
    const lostEnterPending = sendGuarded('lost enter ack')
    await vi.advanceTimersByTimeAsync(1_000)
    const lostEnterResult = await lostEnterPending
    expect(lostEnterResult).toEqual({ status: 'unconfirmed', code: 'runtime-unverifiable' })
    expect(classifyActiveAgentNotesSendOutcome(lostEnterResult)).toEqual({
      kind: 'unknown',
      stage: 'submitted'
    })

    // Settled paste + settled Enter succeeds on the pinned host.
    sim.writesByRuntimeId.clear()
    nextEnter = { accepted: true, writeSettlement: WRITE_ACCEPTED }
    const okPending = sendGuarded('settled ok')
    await vi.advanceTimersByTimeAsync(1_000)
    const okResult = await okPending
    expect(okResult).toEqual({ status: 'sent' })
    expect(classifyActiveAgentNotesSendOutcome(okResult)).toEqual({
      kind: 'delivered',
      stage: 'submitted'
    })
    expect(sim.writesByRuntimeId.get('rt-1')).toEqual([
      wrapTerminalBracketedPasteText('settled ok'),
      '\r'
    ])

    // Unfenced same-window send still works against an older host without incarnation-guard or writeSettlement.
    clearRuntimeCompatibilityCache()
    const oldSim = installHostSimulator({
      environmentId: ENV_ID,
      pairingRevision: 5,
      runtimeId: 'rt-legacy',
      capabilities: [],
      onTerminalSend: () => ({ accepted: true })
    })
    const legacyPending = sendPromptWithGuardedPasteAndEnter(
      { kind: 'environment', environmentId: ENV_ID },
      { handle: HANDLE },
      'legacy same-window',
      { allowLegacyFallback: false }
    )
    await vi.advanceTimersByTimeAsync(1_000)
    expect(await legacyPending).toEqual({ status: 'sent' })
    expect(oldSim.writesByRuntimeId.get('rt-legacy')).toEqual([
      wrapTerminalBracketedPasteText('legacy same-window'),
      '\r'
    ])
  })
})
