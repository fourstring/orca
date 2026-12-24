import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentStatusIpcPayload } from '../../../../shared/agent-status/contracts/agent-status-ipc-payload'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../shared/execution-host/execution-host'
import { RUNTIME_CAPABILITIES } from '../../../../shared/remote-runtime/protocol/protocol-version'
import { wrapTerminalBracketedPasteText } from '../../../../shared/terminal/input/terminal-bracketed-paste-text'
import { TERMINAL_INPUT_CHUNK_MAX_BYTES } from '../../../../shared/terminal/input/terminal-input'
import {
  WRITE_ACCEPTED,
  writeRefused,
  writeUnverifiable,
  type WriteSettlement
} from '../../../../shared/terminal/pty/lifecycle/pty-write-settlement'
import { TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY } from '../../../../shared/terminal/runtime-policy/terminal-runtime-capabilities'
import type { IPtyProvider } from '../../../providers/pty/provider-contract'
import { settledWriteStub } from '../../../providers/testing/settled-pty-write-stub'
import { ptyOwnership } from '../../../ipc/pty/provider/ownership-state'
import { getLocalPtyProvider, setLocalPtyProvider } from '../../../ipc/pty/provider/registry'
import { writePtyFromRuntimeController } from '../../../ipc/pty/runtime/runtime-pty-write'
import type { RuntimeNotifier } from '../../client/events/runtime-notifier-contract'
import { OrchestrationDb } from '../../orchestration/db/orchestration-db'
import {
  createRuntime,
  driveToLiveIdle,
  LEAF_ID,
  PANE_KEY,
  PTY_ID,
  TAB_ID,
  TERMINAL_HANDLE,
  WORKTREE_ID
} from '../../orchestration/mailbox/terminal-pointer/orchestration-mailbox-notification-test-harness'
import { RpcDispatcher } from '../../rpc/dispatcher'
import { TERMINAL_QUERY_METHODS } from '../../rpc/methods/terminal/terminal-query-methods'
import { TERMINAL_SEND_METHODS } from '../../rpc/methods/terminal/terminal-send-method'
import { registerBoundPty } from '../layout/bind-first-pane.test-fixture'

const INITIAL_INCARNATION = 'mailbox-incarnation'
const REPLACEMENT_INCARNATION = 'replacement-incarnation'
const WOKEN_PTY_ID = 'pty-woken'
const WOKEN_INCARNATION = 'woken-incarnation'
const DESKTOP_CLIENT = { id: 'orca-desktop', type: 'desktop' as const }

const openDatabases: { close(): void }[] = []
const originalLocalPtyProvider = getLocalPtyProvider()

function createMemoryDb(): OrchestrationDb {
  const db = new OrchestrationDb(':memory:')
  openDatabases.push(db)
  return db
}

afterEach(() => {
  vi.useRealTimers()
  setLocalPtyProvider(originalLocalPtyProvider)
  ptyOwnership.clear()
  for (const db of openDatabases.splice(0)) {
    db.close()
  }
})

function createTerminalDispatcher(runtime: Awaited<ReturnType<typeof createRuntime>>['runtime']) {
  const dispatcher = new RpcDispatcher({
    runtime,
    methods: [...TERMINAL_QUERY_METHODS, ...TERMINAL_SEND_METHODS]
  })
  let nextId = 0
  return {
    call: (
      method: 'terminal.agentStatus' | 'terminal.send' | 'terminal.list',
      params: Record<string, unknown>,
      orchestrationRequestId?: string
    ) =>
      dispatcher.dispatch({
        id: `req-${++nextId}`,
        authToken: 'test-auth-token',
        method,
        ...(orchestrationRequestId ? { orchestrationRequestId } : {}),
        params
      })
  }
}

function windowGraph(ptyId: string | null) {
  return {
    tabs: [
      {
        tabId: TAB_ID,
        worktreeId: WORKTREE_ID,
        title: 'Codex',
        activeLeafId: LEAF_ID,
        layout: null
      }
    ],
    leaves: [{ tabId: TAB_ID, worktreeId: WORKTREE_ID, leafId: LEAF_ID, paneRuntimeId: 1, ptyId }],
    mountedLeaves: [{ tabId: TAB_ID, leafId: LEAF_ID, paneRuntimeId: 1 }]
  }
}

function sleepRow(receivedAt: number, ptyId?: string): AgentStatusIpcPayload {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: slept-pane state reads only paneKey, receivedAt and paneSleep.
  return {
    paneKey: PANE_KEY,
    receivedAt,
    ...(ptyId ? { paneSleep: { ptyId } } : {})
  } as AgentStatusIpcPayload
}

function installWakeHandler(
  runtime: Awaited<ReturnType<typeof createRuntime>>['runtime'],
  resumeSleepingAgents: NonNullable<RuntimeNotifier['resumeSleepingAgents']>
): void {
  const members: Partial<RuntimeNotifier> = { resumeSleepingAgents }
  runtime.setNotifier(
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: wake paths only invoke resumeSleepingAgents; other notifier hooks are no-ops.
    new Proxy(members, {
      get: (_target, key) => (key === 'resumeSleepingAgents' ? resumeSleepingAgents : vi.fn())
    }) as RuntimeNotifier
  )
  runtime.startRestoredPane = async (pane, trigger) => {
    const paneKey = `${pane.tabId}:${pane.leafId}`
    if (!(await resumeSleepingAgents(pane.worktreeId, paneKey, false, trigger.launchToken))) {
      throw new Error('terminal_not_started')
    }
    return WOKEN_PTY_ID
  }
}

function swapBoundPtyIncarnation(
  runtime: Awaited<ReturnType<typeof createRuntime>>['runtime'],
  incarnationId: string,
  launchAgent: 'codex' | 'claude' | 'omp' | null = 'codex',
  title?: string
): void {
  registerBoundPty(runtime, PTY_ID, WORKTREE_ID, null, {
    tabId: TAB_ID,
    leafId: LEAF_ID,
    incarnationId,
    terminalHandle: TERMINAL_HANDLE,
    ...(launchAgent
      ? { agentLaunchAuthority: { launchToken: `launch-${incarnationId}`, launchAgent } }
      : {})
  })
  if (title) {
    runtime.onPtyData(PTY_ID, `\x1b]0;${title}\x07`, 1)
  }
}

async function rotateSamePtyIncarnation(
  runtime: Awaited<ReturnType<typeof createRuntime>>['runtime'],
  incarnationId: string
): Promise<void> {
  swapBoundPtyIncarnation(runtime, incarnationId, 'codex', 'Codex done')
  await runtime.serializeMainTerminalBuffer(PTY_ID)
}

type TerminalSendReply = {
  send: {
    handle: string
    accepted: boolean
    bytesWritten: number
    writeSettlement?: WriteSettlement
    prompt?: unknown
  }
  mutation?: { requestId: string; replayed: boolean }
}

type RpcReply = Awaited<ReturnType<ReturnType<typeof createTerminalDispatcher>['call']>>

function expectSendMatch(reply: RpcReply, send: Record<string, unknown>): void {
  expect(reply).toMatchObject({ ok: true, result: { send } })
}

function expectReplayedMutation(reply: RpcReply, requestId: string): void {
  expect(reply).toMatchObject({ ok: true, result: { mutation: { requestId, replayed: true } } })
}

function expectUnverifiableSend(reply: RpcReply, reason: string, handle = TERMINAL_HANDLE): void {
  expectSendMatch(reply, {
    handle,
    accepted: false,
    bytesWritten: 0,
    writeSettlement: { outcome: 'unverifiable', reason, bytesHandedToTransport: true }
  })
}

function expectPartialWriteNoPrompt(reply: RpcReply, handle = TERMINAL_HANDLE): void {
  expectUnverifiableSend(reply, 'partial_write', handle)
  if (reply.ok) {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: terminal.send replies always carry a send payload.
    expect((reply.result as TerminalSendReply).send.prompt).toBeUndefined()
  }
}

function fencedPromptParams(expectedIncarnationId: string, text: string) {
  return {
    terminal: TERMINAL_HANDLE,
    expectedIncarnationId,
    text,
    enter: true,
    agentPrompt: true,
    client: DESKTOP_CLIENT
  }
}

function fencedGuardedSendParams(expectedIncarnationId: string, extra: Record<string, unknown>) {
  return {
    terminal: TERMINAL_HANDLE,
    expectedIncarnationId,
    requireAgentStatus: 'sendable',
    client: DESKTOP_CLIENT,
    ...extra
  }
}

function appendWrite(map: Map<string, string[]>, key: string, data: string): void {
  const list = map.get(key) ?? []
  list.push(data)
  map.set(key, list)
}

describe('terminal incarnation-guarded status and send', () => {
  it('publishes terminal.send-incarnation-guard.v1 in runtime capabilities', () => {
    expect(RUNTIME_CAPABILITIES).toContain(TERMINAL_SEND_INCARNATION_GUARD_RUNTIME_CAPABILITY)
  })

  it('refuses fenced status and send on a slept agent without waking it', async () => {
    const db = createMemoryDb()
    let rows: AgentStatusIpcPayload[] = []
    const { runtime } = await createRuntime(db, { getAgentStatusSnapshotForPane: () => rows })
    const writesByPty = new Map<string, string[]>()
    const write = vi.fn((ptyId: string, data: string) => {
      appendWrite(writesByPty, ptyId, data)
      return true
    })
    runtime.setPtyController({
      write,
      writeWithSettlement: settledWriteStub(write),
      kill: vi.fn(),
      getForegroundProcess: async () => 'codex'
    })
    await driveToLiveIdle(runtime)
    const handle = runtime.getTerminalHandleForPaneKey(PANE_KEY)!

    rows = [sleepRow(1, PTY_ID)]
    const settleStop = runtime.intentionalPtyStops.mark(PTY_ID, 'reversible', INITIAL_INCARNATION)
    await runtime.onPtyExit(PTY_ID, 0, INITIAL_INCARNATION, { providerExitObserved: true })
    settleStop(true)
    await runtime.syncWindowGraph(1, windowGraph(null))
    expect(runtime.sleptAgentHandleForPane(PANE_KEY)).toBe(handle)

    installWakeHandler(runtime, async () => {
      const name = runtime.sleptPaneHandleForSpawn(PANE_KEY)
      registerBoundPty(runtime, WOKEN_PTY_ID, WORKTREE_ID, null, {
        tabId: TAB_ID,
        leafId: LEAF_ID,
        incarnationId: WOKEN_INCARNATION,
        agentLaunchAuthority: { launchToken: 'launch-woken', launchAgent: 'codex' }
      })
      if (name) {
        runtime.registerPreAllocatedHandleForPty(WOKEN_PTY_ID, name)
      }
      rows = [sleepRow(2)]
      await runtime.syncWindowGraph(1, windowGraph(WOKEN_PTY_ID))
      runtime.onPtyData(WOKEN_PTY_ID, '\x1b]0;Codex done\x07', 1)
      await runtime.serializeMainTerminalBuffer(WOKEN_PTY_ID)
      return true
    })

    const rpc = createTerminalDispatcher(runtime)
    const statusReply = await rpc.call('terminal.agentStatus', {
      terminal: handle,
      expectedIncarnationId: INITIAL_INCARNATION
    })
    expect(statusReply.ok).toBe(false)
    if (!statusReply.ok) {
      expect(statusReply.error.message).toContain('terminal_handle_stale')
    }
    expect(runtime.sleptAgentHandleForPane(PANE_KEY)).toBe(handle)

    expectSendMatch(
      await rpc.call('terminal.send', {
        terminal: handle,
        expectedIncarnationId: INITIAL_INCARNATION,
        text: wrapTerminalBracketedPasteText('cross-window note'),
        requireAgentStatus: 'sendable',
        client: DESKTOP_CLIENT
      }),
      { handle, accepted: false, bytesWritten: 0 }
    )
    expect(runtime.sleptAgentHandleForPane(PANE_KEY)).toBe(handle)

    expectSendMatch(
      await rpc.call(
        'terminal.send',
        { ...fencedPromptParams(INITIAL_INCARNATION, 'keyed prompt'), terminal: handle },
        'fenced-slept-prompt-1'
      ),
      { handle, accepted: false, bytesWritten: 0 }
    )
    expect(runtime.sleptAgentHandleForPane(PANE_KEY)).toBe(handle)
    expect(writesByPty.size).toBe(0)

    expectSendMatch(
      await rpc.call('terminal.send', {
        terminal: handle,
        text: 'wake-now',
        client: DESKTOP_CLIENT
      }),
      { handle, accepted: true, bytesWritten: 8 }
    )
    expect(runtime.sleptAgentHandleForPane(PANE_KEY)).toBeNull()
    expect(writesByPty.get(WOKEN_PTY_ID)).toEqual(['wake-now'])
  })

  it('refuses fenced status and send on an unstarted restored pane', async () => {
    const db = createMemoryDb()
    const prior = await createRuntime(db, { launchAgent: null })
    const { runtime, write } = await createRuntime(db, {
      restartOf: prior.runtime,
      launchAgent: null
    })
    const startedPanes: string[] = []
    runtime.startRestoredPane = async (pane) => {
      startedPanes.push(`${pane.tabId}:${pane.leafId}`)
      registerBoundPty(runtime, 'pty-restored', WORKTREE_ID, null, {
        tabId: pane.tabId,
        leafId: pane.leafId,
        incarnationId: 'restored-incarnation'
      })
      return 'pty-restored'
    }

    const listedBefore = (await runtime.listTerminals()).terminals.find(
      (terminal) => terminal.tabId === TAB_ID && terminal.leafId === LEAF_ID
    )!
    expect(listedBefore.ptyId).toBeNull()
    const rpc = createTerminalDispatcher(runtime)

    expect(
      (
        await rpc.call('terminal.agentStatus', {
          terminal: listedBefore.handle,
          expectedIncarnationId: INITIAL_INCARNATION
        })
      ).ok
    ).toBe(false)

    expectSendMatch(
      await rpc.call('terminal.send', {
        terminal: listedBefore.handle,
        expectedIncarnationId: INITIAL_INCARNATION,
        text: 'do not start',
        client: DESKTOP_CLIENT
      }),
      { handle: listedBefore.handle, accepted: false, bytesWritten: 0 }
    )
    expect(startedPanes).toEqual([])
    expect(write.mock.calls).toEqual([])
    const listed = (await runtime.listTerminals()).terminals.find(
      (terminal) => terminal.tabId === TAB_ID && terminal.leafId === LEAF_ID
    )
    expect(listed?.ptyId ?? null).toBeNull()

    expectSendMatch(
      await rpc.call('terminal.send', {
        terminal: listedBefore.handle,
        text: 'start-now',
        client: DESKTOP_CLIENT
      }),
      { handle: listedBefore.handle, accepted: true, bytesWritten: 9 }
    )
    expect(startedPanes).toEqual([PANE_KEY])
  })

  it('rejects agentStatus when ptyId swaps incarnation during async check', async () => {
    const db = createMemoryDb()
    let armRotation = false
    let rotatedDuringCheck = false
    let runtimeRef!: Awaited<ReturnType<typeof createRuntime>>['runtime']
    const { runtime } = await createRuntime(db, {
      launchAgent: null,
      foregroundProcess: async () => {
        if (armRotation && !rotatedDuringCheck) {
          rotatedDuringCheck = true
          await rotateSamePtyIncarnation(runtimeRef, REPLACEMENT_INCARNATION)
        }
        return 'codex'
      }
    })
    runtimeRef = runtime
    await runtime.listTerminals()
    armRotation = true

    const rpc = createTerminalDispatcher(runtime)
    const staleStatus = await rpc.call('terminal.agentStatus', {
      terminal: TERMINAL_HANDLE,
      expectedIncarnationId: INITIAL_INCARNATION
    })
    expect(rotatedDuringCheck).toBe(true)
    expect(staleStatus.ok).toBe(false)
    if (!staleStatus.ok) {
      expect(staleStatus.error.message).toContain('terminal_handle_stale')
    }

    const currentStatus = await rpc.call('terminal.agentStatus', {
      terminal: TERMINAL_HANDLE,
      expectedIncarnationId: REPLACEMENT_INCARNATION
    })
    expect(currentStatus).toMatchObject({
      ok: true,
      result: { agentStatus: { handle: TERMINAL_HANDLE, isRunningAgent: true, status: 'idle' } }
    })
  })

  it('fences two-step paste and Enter across same-ptyId incarnation swaps', async () => {
    const db = createMemoryDb()
    const { runtime } = await createRuntime(db)
    let activeIncarnation = INITIAL_INCARNATION
    const writesByIncarnation = new Map<string, string[]>()
    const write = vi.fn((_ptyId: string, data: string) => {
      appendWrite(writesByIncarnation, activeIncarnation, data)
      return true
    })
    runtime.setPtyController({
      write,
      writeWithSettlement: settledWriteStub(write),
      kill: vi.fn(),
      getForegroundProcess: async () => 'codex'
    })
    await driveToLiveIdle(runtime)
    const rpc = createTerminalDispatcher(runtime)

    const firstPaste = wrapTerminalBracketedPasteText('ship note 1')
    const idleStatus = {
      ok: true,
      result: { agentStatus: { handle: TERMINAL_HANDLE, isRunningAgent: true, status: 'idle' } }
    }
    expect(
      await rpc.call('terminal.agentStatus', {
        terminal: TERMINAL_HANDLE,
        expectedIncarnationId: INITIAL_INCARNATION
      })
    ).toMatchObject(idleStatus)
    expectSendMatch(
      await rpc.call(
        'terminal.send',
        fencedGuardedSendParams(INITIAL_INCARNATION, { text: firstPaste })
      ),
      { handle: TERMINAL_HANDLE, accepted: true }
    )
    expect(
      await rpc.call('terminal.agentStatus', {
        terminal: TERMINAL_HANDLE,
        expectedIncarnationId: INITIAL_INCARNATION
      })
    ).toMatchObject(idleStatus)
    expectSendMatch(
      await rpc.call(
        'terminal.send',
        fencedGuardedSendParams(INITIAL_INCARNATION, { enter: true })
      ),
      { handle: TERMINAL_HANDLE, accepted: true, bytesWritten: 1 }
    )
    expect(writesByIncarnation.get(INITIAL_INCARNATION)).toEqual([firstPaste, '\r'])

    const secondPaste = wrapTerminalBracketedPasteText('note before swap')
    expectSendMatch(
      await rpc.call(
        'terminal.send',
        fencedGuardedSendParams(INITIAL_INCARNATION, { text: secondPaste })
      ),
      { handle: TERMINAL_HANDLE, accepted: true }
    )

    activeIncarnation = REPLACEMENT_INCARNATION
    await rotateSamePtyIncarnation(runtime, REPLACEMENT_INCARNATION)

    expect(
      (
        await rpc.call('terminal.agentStatus', {
          terminal: TERMINAL_HANDLE,
          expectedIncarnationId: INITIAL_INCARNATION
        })
      ).ok
    ).toBe(false)
    expectSendMatch(
      await rpc.call(
        'terminal.send',
        fencedGuardedSendParams(INITIAL_INCARNATION, { enter: true })
      ),
      { handle: TERMINAL_HANDLE, accepted: false, bytesWritten: 0 }
    )
    expectSendMatch(
      await rpc.call(
        'terminal.send',
        fencedGuardedSendParams(INITIAL_INCARNATION, {
          text: wrapTerminalBracketedPasteText('stale target paste')
        })
      ),
      { handle: TERMINAL_HANDLE, accepted: false, bytesWritten: 0 }
    )
    expect(writesByIncarnation.get(REPLACEMENT_INCARNATION) ?? []).toEqual([])
    expect(writesByIncarnation.get(INITIAL_INCARNATION)).toEqual([firstPaste, '\r', secondPaste])
  })

  it('reports partial_write settlement on mid-paste incarnation swap', async () => {
    const db = createMemoryDb()
    const { runtime } = await createRuntime(db)
    let activeIncarnation = INITIAL_INCARNATION
    const writesByIncarnation = new Map<string, string[]>()
    const write = vi.fn((_ptyId: string, data: string) => {
      appendWrite(writesByIncarnation, activeIncarnation, data)
      if (activeIncarnation === INITIAL_INCARNATION) {
        activeIncarnation = REPLACEMENT_INCARNATION
        swapBoundPtyIncarnation(runtime, REPLACEMENT_INCARNATION, 'codex', 'Codex done')
      }
      return true
    })
    runtime.setPtyController({
      write,
      writeWithSettlement: settledWriteStub(write),
      kill: vi.fn(),
      getForegroundProcess: async () => 'codex'
    })
    await driveToLiveIdle(runtime)

    const rpc = createTerminalDispatcher(runtime)
    const multiChunkPaste = wrapTerminalBracketedPasteText(
      'a'.repeat(TERMINAL_INPUT_CHUNK_MAX_BYTES + 4096)
    )
    expectUnverifiableSend(
      await rpc.call(
        'terminal.send',
        fencedGuardedSendParams(INITIAL_INCARNATION, { text: multiChunkPaste })
      ),
      'partial_write'
    )
    expect(writesByIncarnation.get(INITIAL_INCARNATION)).toHaveLength(1)
    expect(writesByIncarnation.get(INITIAL_INCARNATION)?.[0]?.length).toBe(
      TERMINAL_INPUT_CHUNK_MAX_BYTES
    )
    expect(writesByIncarnation.get(REPLACEMENT_INCARNATION) ?? []).toEqual([])
  })

  it('keeps settled agentPrompt pre-write refusal zero-write and post-paste failures uncertain without fake receipts', async () => {
    const db = createMemoryDb()
    const { runtime } = await createRuntime(db, {
      launchAgent: 'claude',
      foregroundProcess: async () => 'claude'
    })
    let activeIncarnation = INITIAL_INCARNATION
    let mode: 'refuse-enter' | 'swap-after-paste' | 'accept-all' = 'refuse-enter'
    const writesByIncarnation = new Map<string, string[]>()
    runtime.setPtyController({
      write: vi.fn(() => true),
      writeWithSettlement: (_ptyId, data) => {
        if (mode === 'refuse-enter' && data === '\r') {
          return writeRefused('provider_refused_write')
        }
        appendWrite(writesByIncarnation, activeIncarnation, data)
        if (mode === 'swap-after-paste' && activeIncarnation === INITIAL_INCARNATION) {
          activeIncarnation = REPLACEMENT_INCARNATION
          swapBoundPtyIncarnation(runtime, REPLACEMENT_INCARNATION, 'claude', 'Claude done')
        }
        return WRITE_ACCEPTED
      },
      kill: vi.fn(),
      getForegroundProcess: async () => 'claude'
    })
    await driveToLiveIdle(runtime)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const rpc = createTerminalDispatcher(runtime)

    const preWriteRefusal = await rpc.call(
      'terminal.send',
      fencedPromptParams('wrong-incarnation', 'never pasted')
    )
    expectSendMatch(preWriteRefusal, { handle: TERMINAL_HANDLE, accepted: false, bytesWritten: 0 })
    if (preWriteRefusal.ok) {
      // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: terminal.send replies always carry a send payload.
      const { send } = preWriteRefusal.result as TerminalSendReply
      expect(send.writeSettlement).toBeUndefined()
      expect(send.prompt).toBeUndefined()
    }
    expect(writesByIncarnation.size).toBe(0)

    const enterParams = fencedPromptParams(INITIAL_INCARNATION, 'enter refused prompt')
    const enterRefusedPending = rpc.call('terminal.send', enterParams, 'settled-enter-refused-1')
    await vi.advanceTimersByTimeAsync(10_000)
    expectPartialWriteNoPrompt(await enterRefusedPending)
    expect(writesByIncarnation.get(INITIAL_INCARNATION)).toEqual([
      wrapTerminalBracketedPasteText('enter refused prompt')
    ])
    expectReplayedMutation(
      await rpc.call('terminal.send', enterParams, 'settled-enter-refused-1'),
      'settled-enter-refused-1'
    )
    expect(writesByIncarnation.get(INITIAL_INCARNATION)).toHaveLength(1)

    mode = 'accept-all'
    const okParams = fencedPromptParams(INITIAL_INCARNATION, 'accepted checkpoint prompt')
    const acceptedPending = rpc.call('terminal.send', okParams, 'settled-accepted-1')
    await vi.advanceTimersByTimeAsync(10_000)
    expectSendMatch(await acceptedPending, {
      handle: TERMINAL_HANDLE,
      accepted: true,
      writeSettlement: { outcome: 'accepted' },
      prompt: {
        requestId: 'settled-accepted-1',
        stages: ['input_accepted'],
        processIncarnation: INITIAL_INCARNATION
      }
    })
    expectReplayedMutation(
      await rpc.call('terminal.send', okParams, 'settled-accepted-1'),
      'settled-accepted-1'
    )
    expect(writesByIncarnation.get(INITIAL_INCARNATION)).toEqual([
      wrapTerminalBracketedPasteText('enter refused prompt'),
      wrapTerminalBracketedPasteText('accepted checkpoint prompt'),
      '\r'
    ])

    mode = 'swap-after-paste'
    const swapParams = fencedPromptParams(INITIAL_INCARNATION, 'swap after paste')
    const swapPending = rpc.call('terminal.send', swapParams, 'settled-swap-after-paste-1')
    await vi.advanceTimersByTimeAsync(10_000)
    expectPartialWriteNoPrompt(await swapPending)
    expect(writesByIncarnation.get(REPLACEMENT_INCARNATION) ?? []).toEqual([])
    expectReplayedMutation(
      await rpc.call('terminal.send', swapParams, 'settled-swap-after-paste-1'),
      'settled-swap-after-paste-1'
    )
    expect(writesByIncarnation.get(REPLACEMENT_INCARNATION) ?? []).toEqual([])
  })

  it('preserves uncertainty on same-frame OMP submit swap and post-submit verification swap', async () => {
    const db = createMemoryDb()
    const { runtime } = await createRuntime(db, {
      launchAgent: 'omp',
      foregroundProcess: async () => 'omp'
    })
    let activeIncarnation = INITIAL_INCARNATION
    let swapMode: 'immediate' | 'during-verify' = 'immediate'
    const writesByIncarnation = new Map<string, string[]>()
    const swapTo = (nextIncarnation: string): void => {
      activeIncarnation = nextIncarnation
      swapBoundPtyIncarnation(runtime, nextIncarnation, 'omp', 'OMP done')
    }
    runtime.setPtyController({
      write: vi.fn(() => true),
      writeWithSettlement: (_ptyId, data) => {
        appendWrite(writesByIncarnation, activeIncarnation, data)
        if (swapMode === 'immediate') {
          swapTo(REPLACEMENT_INCARNATION)
        } else {
          setTimeout(() => swapTo('third-incarnation'), 10)
        }
        return WRITE_ACCEPTED
      },
      kill: vi.fn(),
      getForegroundProcess: async () => 'omp'
    })
    await driveToLiveIdle(runtime)
    const rpc = createTerminalDispatcher(runtime)

    const ompParams = fencedPromptParams(INITIAL_INCARNATION, 'omp joined')
    expectPartialWriteNoPrompt(await rpc.call('terminal.send', ompParams, 'omp-same-frame-swap-1'))
    expectReplayedMutation(
      await rpc.call('terminal.send', ompParams, 'omp-same-frame-swap-1'),
      'omp-same-frame-swap-1'
    )
    expect(writesByIncarnation.get(INITIAL_INCARNATION)).toEqual([
      `${wrapTerminalBracketedPasteText('omp joined')}\r`
    ])
    expect(writesByIncarnation.get(REPLACEMENT_INCARNATION) ?? []).toEqual([])

    await runtime.serializeMainTerminalBuffer(PTY_ID)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    swapMode = 'during-verify'
    const verifyPending = rpc.call(
      'terminal.send',
      fencedPromptParams(REPLACEMENT_INCARNATION, 'omp verify swap')
    )
    await vi.advanceTimersByTimeAsync(100)
    expectPartialWriteNoPrompt(await verifyPending)
    expect(writesByIncarnation.get(REPLACEMENT_INCARNATION)).toEqual([
      `${wrapTerminalBracketedPasteText('omp verify swap')}\r`
    ])
    expect(writesByIncarnation.get('third-incarnation') ?? []).toEqual([])
  })

  it('omits unsupported input_accepted receipt and preserves settlement on chunked prompt swap or exit', async () => {
    const db = createMemoryDb()
    const { runtime } = await createRuntime(db, {
      launchAgent: null,
      foregroundProcess: async () => 'bash'
    })
    let activeIncarnation = INITIAL_INCARNATION
    let afterFirstChunk: 'swap' | 'exit' = 'swap'
    const writesByIncarnation = new Map<string, string[]>()
    runtime.setPtyController({
      write: vi.fn(() => true),
      writeWithSettlement: async (_ptyId, data) => {
        appendWrite(writesByIncarnation, activeIncarnation, data)
        if (afterFirstChunk === 'swap') {
          activeIncarnation = REPLACEMENT_INCARNATION
          swapBoundPtyIncarnation(runtime, REPLACEMENT_INCARNATION, null)
        } else {
          await runtime.onPtyExit(PTY_ID, 0, activeIncarnation, { providerExitObserved: true })
        }
        return WRITE_ACCEPTED
      },
      kill: vi.fn(),
      getForegroundProcess: async () => 'bash'
    })
    await runtime.listTerminals()
    const rpc = createTerminalDispatcher(runtime)
    const largePrompt = 'x'.repeat(TERMINAL_INPUT_CHUNK_MAX_BYTES + 256)
    const swapParams = fencedPromptParams(INITIAL_INCARNATION, largePrompt)
    expectPartialWriteNoPrompt(
      await rpc.call('terminal.send', swapParams, 'chunked-swap-receipt-1')
    )
    expect(writesByIncarnation.get(INITIAL_INCARNATION)).toHaveLength(1)
    expect(writesByIncarnation.get(REPLACEMENT_INCARNATION) ?? []).toEqual([])
    expectReplayedMutation(
      await rpc.call('terminal.send', swapParams, 'chunked-swap-receipt-1'),
      'chunked-swap-receipt-1'
    )
    expect(writesByIncarnation.get(REPLACEMENT_INCARNATION) ?? []).toEqual([])

    afterFirstChunk = 'exit'
    expectPartialWriteNoPrompt(
      await rpc.call(
        'terminal.send',
        fencedPromptParams(REPLACEMENT_INCARNATION, largePrompt),
        'chunked-exit-receipt-1'
      )
    )
  })

  it('settles real controller writes for first-chunk throws, lost Enter ack, cumulative chunks, and held-input swaps', async () => {
    const db = createMemoryDb()
    const { runtime } = await createRuntime(db)
    const pendingHeldInputWriteByPty = new Map<string, Promise<void>>()
    let activeIncarnation = INITIAL_INCARNATION
    const writesByIncarnation = new Map<string, string[]>()
    let nextSettlement: (data: string) => WriteSettlement | Promise<WriteSettlement> = () =>
      WRITE_ACCEPTED
    let onEnterSettledWrite: (() => void) | null = null
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: writePtyFromRuntimeController reads only write and writeWithSettlement.
    const fakeProvider = {
      write: vi.fn(() => true),
      writeWithSettlement: (_ptyId: string, data: string) => {
        const settlement = nextSettlement(data)
        if (settlement && 'outcome' in settlement && settlement.outcome === 'accepted') {
          appendWrite(writesByIncarnation, activeIncarnation, data)
        }
        return settlement
      }
    } as unknown as IPtyProvider
    setLocalPtyProvider(fakeProvider)
    ptyOwnership.set(PTY_ID, LOCAL_EXECUTION_HOST_ID)
    const controllerDeps = { runtime, pendingHeldInputWriteByPty }
    runtime.setPtyController({
      write: (ptyId, data, kind, enc) =>
        writePtyFromRuntimeController(
          controllerDeps,
          ptyId,
          data,
          kind,
          enc === 'latin1' ? { encoding: enc } : undefined
        ),
      writeWithSettlement: (ptyId, data, kind, enc, opts) => {
        const res = writePtyFromRuntimeController(controllerDeps, ptyId, data, kind, {
          waitForSettlement: true,
          ...(enc === 'latin1' ? { encoding: enc } : {}),
          ...(opts?.beforeQueuedWrite ? { beforeQueuedWrite: opts.beforeQueuedWrite } : {})
        })
        onEnterSettledWrite?.()
        return res
      },
      kill: vi.fn(),
      getForegroundProcess: async () => 'codex'
    })
    await driveToLiveIdle(runtime)
    const rpc = createTerminalDispatcher(runtime)
    const sendSettled = (incarnation: string, extra: Record<string, unknown>) =>
      rpc.call(
        'terminal.send',
        fencedGuardedSendParams(incarnation, { requireWriteSettlement: true, ...extra })
      )

    nextSettlement = () => {
      throw new Error('daemon socket snapped after handoff')
    }
    expectUnverifiableSend(
      await sendSettled(INITIAL_INCARNATION, {
        text: wrapTerminalBracketedPasteText('throw first')
      }),
      'provider_threw_after_handoff'
    )

    nextSettlement = () => Promise.resolve(writeUnverifiable('transport_settlement_lost', true))
    expectUnverifiableSend(
      await sendSettled(INITIAL_INCARNATION, { enter: true }),
      'transport_settlement_lost'
    )

    let chunkIndex = 0
    nextSettlement = () =>
      ++chunkIndex === 1 ? WRITE_ACCEPTED : writeUnverifiable('transport_settlement_lost', false)
    expectUnverifiableSend(
      await sendSettled(INITIAL_INCARNATION, {
        text: wrapTerminalBracketedPasteText('b'.repeat(TERMINAL_INPUT_CHUNK_MAX_BYTES + 128))
      }),
      'partial_write'
    )

    nextSettlement = () => WRITE_ACCEPTED
    const armHeld = () => {
      let release!: () => void
      pendingHeldInputWriteByPty.set(PTY_ID, new Promise<void>((r) => void (release = r)))
      const entered = new Promise<void>((r) => void (onEnterSettledWrite = r))
      return { release, entered }
    }

    const heldSwap = armHeld()
    const queuedDuringSwap = sendSettled(INITIAL_INCARNATION, {
      text: wrapTerminalBracketedPasteText('blocked behind held input')
    })
    await heldSwap.entered
    onEnterSettledWrite = null
    activeIncarnation = REPLACEMENT_INCARNATION
    await rotateSamePtyIncarnation(runtime, REPLACEMENT_INCARNATION)
    heldSwap.release()
    expectSendMatch(await queuedDuringSwap, {
      handle: TERMINAL_HANDLE,
      accepted: false,
      bytesWritten: 0,
      writeSettlement: { outcome: 'refused', reason: 'provider_refused_write' }
    })
    expect(writesByIncarnation.get(REPLACEMENT_INCARNATION) ?? []).toEqual([])

    const heldSame = armHeld()
    const queuedSame = sendSettled(REPLACEMENT_INCARNATION, {
      text: wrapTerminalBracketedPasteText('ordered after held')
    })
    await heldSame.entered
    onEnterSettledWrite = null
    expect(writesByIncarnation.get(REPLACEMENT_INCARNATION) ?? []).toEqual([])
    writesByIncarnation.set(REPLACEMENT_INCARNATION, ['held-input'])
    heldSame.release()
    expectSendMatch(await queuedSame, {
      handle: TERMINAL_HANDLE,
      accepted: true,
      writeSettlement: { outcome: 'accepted' }
    })
    expect(writesByIncarnation.get(REPLACEMENT_INCARNATION)).toEqual([
      'held-input',
      wrapTerminalBracketedPasteText('ordered after held')
    ])
  })
})
