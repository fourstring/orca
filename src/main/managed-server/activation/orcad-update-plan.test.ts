import { describe, expect, it } from 'vitest'
import {
  ORCAD_UPDATE_CHATS_RUNNING_CODE,
  ORCAD_UPDATE_CHATS_UNCOUNTED_CODE
} from '../../../shared/remote-runtime/orcad-lifecycle/orcad-managed-runtime'
import {
  UNVERIFIABLE_ORCAD_TERMINAL_CENSUS,
  type OrcadTerminalCensus
} from '../../../shared/remote-runtime/orcad-lifecycle/orcad-terminal-census'
import { emptyOrcadActivationRecord, type OrcadActivationRecord } from './orcad-activation-record'
import { CURRENT_ORCAD_DAEMON_PROTOCOL } from './orcad-daemon-protocol-crossing'
import { planOrcadUpdate, type OrcadUpdateForce } from './orcad-update-plan'

const activeRecord: OrcadActivationRecord = {
  ...emptyOrcadActivationRecord(),
  active: '0.1.0+aa0100000000',
  activatedAt: '2026-12-01T00:00:00.000Z'
}

function zeroTerminalCensus(chatSessions?: number | null): OrcadTerminalCensus {
  return {
    liveSessions: 0,
    startedSinceActivation: 0,
    daemonProtocolVersion: CURRENT_ORCAD_DAEMON_PROTOCOL.protocolVersion,
    inProcessSessions: 0,
    liveRelays: 0,
    answered: true,
    ...(chatSessions === undefined ? {} : { chatSessions })
  }
}

function plan(
  census: OrcadTerminalCensus,
  options: {
    record?: OrcadActivationRecord
    force?: OrcadUpdateForce
    hostDaemonProtocols?: readonly number[]
  } = {}
) {
  return planOrcadUpdate({
    record: options.record ?? activeRecord,
    candidateVersion: '0.2.0+bb0100000000',
    census,
    candidateDaemonProtocol: CURRENT_ORCAD_DAEMON_PROTOCOL,
    ...(options.hostDaemonProtocols ? { hostDaemonProtocols: options.hostDaemonProtocols } : {}),
    ...(options.force !== undefined ? { force: options.force } : {})
  })
}

describe('planOrcadUpdate chat-only host gating', () => {
  it('defers a chat-only host (liveSessions=0, chatSessions>0) without full force or under live-terminals force', () => {
    const chatOnly = zeroTerminalCensus(1)
    expect(plan(chatOnly)).toMatchObject({
      action: 'defer',
      code: ORCAD_UPDATE_CHATS_RUNNING_CODE
    })
    expect(plan(chatOnly, { force: false })).toMatchObject({
      action: 'defer',
      code: ORCAD_UPDATE_CHATS_RUNNING_CODE
    })
    expect(plan(chatOnly, { force: 'live-terminals' })).toMatchObject({
      action: 'defer',
      code: ORCAD_UPDATE_CHATS_RUNNING_CODE
    })
    expect(plan(chatOnly, { force: true })).toMatchObject({
      action: 'proceed',
      preservesLiveDaemon: false
    })
  })

  it('defers an active host with uncounted chats even when liveSessions=0 unless full force is set', () => {
    for (const uncounted of [zeroTerminalCensus(undefined), zeroTerminalCensus(null)]) {
      expect(plan(uncounted)).toMatchObject({
        action: 'defer',
        code: ORCAD_UPDATE_CHATS_UNCOUNTED_CODE
      })
      expect(plan(uncounted, { force: 'live-terminals' })).toMatchObject({
        action: 'defer',
        code: ORCAD_UPDATE_CHATS_UNCOUNTED_CODE
      })
      expect(plan(uncounted, { force: true })).toMatchObject({
        action: 'proceed',
        preservesLiveDaemon: false
      })
    }
  })

  it('gates active or unknown chats before forceable uncounted-terminal deferrals and blocks terminal-only retry', () => {
    // Exact Codex Round 2 #03 counterexample: answered uncounted terminals with 1 active native chat.
    const uncountedWithChat: OrcadTerminalCensus = {
      liveSessions: null,
      startedSinceActivation: null,
      daemonProtocolVersion: null,
      inProcessSessions: 0,
      chatSessions: 1,
      answered: true
    }
    for (const force of [undefined, false, 'live-terminals', 'uncounted-terminals'] as const) {
      const decision = plan(uncountedWithChat, { force, hostDaemonProtocols: [] })
      expect(decision).toMatchObject({
        action: 'defer',
        code: ORCAD_UPDATE_CHATS_RUNNING_CODE
      })
      expect(decision).not.toHaveProperty('forceable')
    }
    // Only unrestricted full force (explicit loss consent) passes when no daemon runs.
    expect(plan(uncountedWithChat, { force: true, hostDaemonProtocols: [] })).toMatchObject({
      action: 'proceed',
      preservesLiveDaemon: false
    })

    // Unknown chats on an answered uncounted census also defer without offering terminal-only force.
    for (const chatSessions of [undefined, null] as const) {
      const uncountedUnknownChats: OrcadTerminalCensus = {
        liveSessions: null,
        startedSinceActivation: null,
        daemonProtocolVersion: null,
        inProcessSessions: 0,
        answered: true,
        ...(chatSessions === undefined ? {} : { chatSessions })
      }
      for (const force of [undefined, 'live-terminals', 'uncounted-terminals'] as const) {
        const decision = plan(uncountedUnknownChats, { force, hostDaemonProtocols: [] })
        expect(decision).toMatchObject({
          action: 'defer',
          code: ORCAD_UPDATE_CHATS_UNCOUNTED_CODE
        })
        expect(decision).not.toHaveProperty('forceable')
      }
      expect(plan(uncountedUnknownChats, { force: true, hostDaemonProtocols: [] })).toMatchObject({
        action: 'proceed',
        preservesLiveDaemon: false
      })
    }

    // Recovered census (0 terminals + 1 active chat) MUST still defer under terminal-only uncounted confirmation.
    expect(plan(zeroTerminalCensus(1), { force: 'uncounted-terminals' })).toMatchObject({
      action: 'defer',
      code: ORCAD_UPDATE_CHATS_RUNNING_CODE
    })
    expect(plan(zeroTerminalCensus(null), { force: 'uncounted-terminals' })).toMatchObject({
      action: 'defer',
      code: ORCAD_UPDATE_CHATS_UNCOUNTED_CODE
    })

    // Proven 0 chats + answered uncounted terminals offers terminal-only force and proceeds once no daemon runs.
    const uncountedZeroChats: OrcadTerminalCensus = {
      liveSessions: null,
      startedSinceActivation: null,
      daemonProtocolVersion: null,
      inProcessSessions: 0,
      chatSessions: 0,
      answered: true
    }
    expect(plan(uncountedZeroChats)).toMatchObject({
      action: 'defer',
      code: 'orcad_update_terminal_census_unavailable',
      forceable: true
    })
    expect(
      plan(uncountedZeroChats, { force: 'uncounted-terminals', hostDaemonProtocols: [] })
    ).toMatchObject({
      action: 'proceed',
      preservesLiveDaemon: false
    })
  })

  it('proceeds cleanly when zero terminals and zero chats are counted, on initial deploy, or past a stopped incumbent', () => {
    expect(plan(zeroTerminalCensus(0))).toMatchObject({
      action: 'proceed',
      preservesLiveDaemon: false
    })
    expect(
      plan(
        {
          liveSessions: 0,
          startedSinceActivation: 0,
          daemonProtocolVersion: null
        },
        { record: emptyOrcadActivationRecord() }
      )
    ).toMatchObject({
      action: 'proceed',
      preservesLiveDaemon: false
    })
    expect(
      plan(
        {
          ...UNVERIFIABLE_ORCAD_TERMINAL_CENSUS,
          inProcessSessions: 0,
          incumbentStopped: true
        },
        { hostDaemonProtocols: [] }
      )
    ).toMatchObject({
      action: 'proceed',
      preservesLiveDaemon: false
    })
  })
})
