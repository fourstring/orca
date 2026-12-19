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
