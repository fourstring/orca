// @vitest-environment happy-dom
import type { Terminal } from '@xterm/xterm'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { TerminalInputEncoding } from '../../../../../shared/terminal/input/terminal-binary-input'
import type { ConnectPanePtySession } from '../pty-connection/connect-pane-pty-session'
import { installPtyInputForward } from '../pty-connection/input/pty-input-forward'
import { installAgentPreReadyTypedDraft } from '../pty-connection/startup/agent-pre-ready-typed-draft'
import { subscribeToTerminalInputData } from './terminal-user-input-signal'

const draftMocks = vi.hoisted(() => {
  const mocks: {
    waitReadyResolve: ((ready: boolean) => void) | null
    sendAgentDraftPasteContent: ReturnType<typeof vi.fn>
    onTimeout: ReturnType<typeof vi.fn>
  } = {
    waitReadyResolve: null,
    sendAgentDraftPasteContent: vi.fn(async () => true),
    onTimeout: vi.fn()
  }
  return mocks
})

vi.mock('@/lib/agent-session/messaging/paste/agent-draft-readiness', () => ({
  waitForAgentDraftInputReady: vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        draftMocks.waitReadyResolve = resolve
      })
  )
}))

vi.mock('@/lib/agent-session/messaging/paste/agent-draft-paste-content', () => ({
  sendAgentDraftPasteContent: draftMocks.sendAgentDraftPasteContent
}))

vi.mock('@/lib/agent-session/launch/prompt/launch-agent-paste-timeout-notice', () => ({
  createPasteReadinessTimeoutNotice: () => ({ onTimeout: draftMocks.onTimeout })
}))

function stubAs<T>(value: unknown): T {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test doubles implement only the xterm/session surface exercised by input forwarding and pre-ready draft capture.
  return value as T
}

function createFakeTerminal() {
  let onUserInputCb: (() => void) | null = null
  let onDataCb: ((data: string) => void) | null = null
  let onBinaryCb: ((data: string) => void) | null = null
  const terminal = stubAs<Terminal>({
    _core: {
      coreService: {
        onUserInput: (cb: () => void) => {
          onUserInputCb = cb
          return { dispose: () => {} }
        }
      }
    },
    onData: (cb: (data: string) => void) => {
      onDataCb = cb
      return { dispose: () => {} }
    },
    onBinary: (cb: (data: string) => void) => {
      onBinaryCb = cb
      return { dispose: () => {} }
    },
    buffer: { active: { type: 'normal' } },
    element: document.createElement('div')
  })
  return {
    terminal,
    emitUserData: (data: string) => {
      onUserInputCb?.()
      onDataCb?.(data)
    },
    emitBinary: (data: string) => {
      onBinaryCb?.(data)
    }
  }
}

describe('Passive ?1003 binary mouse hover vs pre-ready agent typed draft (#23)', () => {
  const PASSIVE_X10_HOVER = '\x1b[MC\x80\x80'
  const ACTIVE_X10_CLICK = '\x1b[M \x80\x80'

  beforeEach(() => {
    vi.clearAllMocks()
    draftMocks.waitReadyResolve = null
  })

  it('marks passive ?1003 binary hover as non-user input while preserving active binary clicks as user input', () => {
    const fake = createFakeTerminal()
    const observed: {
      data: string
      wasUserInput: boolean
      encoding?: TerminalInputEncoding
    }[] = []
    const sub = subscribeToTerminalInputData(fake.terminal, (data, wasUserInput, encoding) => {
      observed.push({ data, wasUserInput, encoding })
    })

    fake.emitBinary(PASSIVE_X10_HOVER)
    fake.emitBinary(ACTIVE_X10_CLICK)
    sub.dispose()

    expect(observed).toEqual([
      { data: PASSIVE_X10_HOVER, wasUserInput: false, encoding: 'latin1' },
      { data: ACTIVE_X10_CLICK, wasUserInput: true, encoding: 'latin1' }
    ])
  })

  it('forwards passive binary hover to the PTY without discarding the pre-ready typed draft, while active binary click discards it', async () => {
    const runScenario = async (postBindBinaryReport: string) => {
      const fake = createFakeTerminal()
      let currentPtyId: string | null = null
      const sendInput = vi.fn(() => true)
      const session = stubAs<ConnectPanePtySession>({
        disposed: false,
        cacheKey: 'wt-1:pane-1',
        runtimeEnvironmentId: null,
        transportOptions: null,
        paneStartup: { agentLaunch: { agent: 'claude' } },
        startupDraftAgent: 'claude',
        startupDraftPrompt: null,
        ownsStartupDraftPaste: false,
        startupDraftPasteAttempted: false,
        resolveExpectedLaunchTuiAgent: () => 'claude',
        getSleepingRecordForPane: () => null,
        isNativeWindowsConpty: false,
        suppressNativeWindowsIdleCodexFocusReports: false,
        pane: { id: 'pane-1', terminal: fake.terminal },
        transport: {
          getPtyId: () => currentPtyId,
          sendInput
        },
        deps: {
          tabId: 'tab-1',
          worktreeId: 'wt-1',
          replayingPanesRef: { current: new Map() },
          paneTransportsRef: { current: new Map() }
        },
        sendDesktopQueryReplyImmediate: vi.fn(),
        clearPendingTerminalInputIntent: vi.fn(),
        noteTerminalInputForPty: vi.fn(),
        pendingTerminalInputIntentFor: () => null,
        inferIntentFromExactTerminalInput: () => null,
        claimViewportForUserActivity: vi.fn(),
        markAcceptedTerminalInputSent: vi.fn(),
        observeAcceptedShellCommandInput: vi.fn(),
        observeAcceptedTerminalInput: vi.fn(),
        observeSentTerminalInputIntent: vi.fn(),
        requestRecoveryForUndeliverableInput: vi.fn(),
        recordRealUserTerminalInput: vi.fn(),
        scheduleForegroundGridDriftCheck: vi.fn()
      })

      installAgentPreReadyTypedDraft(session)
      installPtyInputForward(session)

      // 1. User types before PTY binds -> captured into pre-ready draft.
      fake.emitUserData('fix tests')
      expect(sendInput).not.toHaveBeenCalled()

      // 2. Fresh PTY binds; mouse report arrives before agent readiness resolves.
      currentPtyId = 'pty-1'
      session.onAgentPreReadyDraftPtyBound?.('pty-1', true)
      fake.emitBinary(postBindBinaryReport)

      // 3. Agent becomes ready.
      draftMocks.waitReadyResolve?.(true)
      await Promise.resolve()
      await Promise.resolve()
      return { sendInput }
    }

    // Passive ?1003 hover: delivered to PTY in latin1, AND typed draft 'fix tests' is delivered!
    const passiveResult = await runScenario(PASSIVE_X10_HOVER)
    expect(passiveResult.sendInput).toHaveBeenCalledWith(PASSIVE_X10_HOVER, 'query-reply', 'latin1')
    expect(draftMocks.sendAgentDraftPasteContent).toHaveBeenCalledTimes(1)
    expect(draftMocks.sendAgentDraftPasteContent).toHaveBeenCalledWith(
      'pty-1',
      'fix tests',
      'driving',
      expect.any(Function),
      undefined
    )
    expect(draftMocks.onTimeout).not.toHaveBeenCalled()

    // Active click: delivered to PTY in latin1 as driving, AND latches liveInputSinceBind so draft drops!
    vi.clearAllMocks()
    draftMocks.waitReadyResolve = null
    const activeResult = await runScenario(ACTIVE_X10_CLICK)
    expect(activeResult.sendInput).toHaveBeenCalledWith(ACTIVE_X10_CLICK, 'driving', 'latin1')
    expect(draftMocks.sendAgentDraftPasteContent).not.toHaveBeenCalled()
    expect(draftMocks.onTimeout).toHaveBeenCalledTimes(1)
  })
})
