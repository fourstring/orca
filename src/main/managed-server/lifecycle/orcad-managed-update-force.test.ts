import { describe, expect, it } from 'vitest'
import {
  ORCAD_UPDATE_CHATS_RUNNING_CODE,
  ORCAD_UPDATE_CHATS_UNCOUNTED_CODE
} from '../../../shared/remote-runtime/orcad-lifecycle/orcad-managed-runtime'
import type { OrcadTerminalCensus } from '../../../shared/remote-runtime/orcad-lifecycle/orcad-terminal-census'
import { emptyOrcadActivationRecord } from '../activation/orcad-activation-record'
import { CURRENT_ORCAD_DAEMON_PROTOCOL } from '../activation/orcad-daemon-protocol-crossing'
import { planOrcadUpdate } from '../activation/orcad-update-plan'
import { managedOrcadUpdateForce } from './orcad-managed-update-decision'

// What a released orcad answers when its daemon never started: no session, in-process, or chat count.
const OLDER_SERVER_UNCOUNTED: OrcadTerminalCensus = {
  liveSessions: null,
  startedSinceActivation: null,
  daemonProtocolVersion: null,
  answered: true
}

// Modern server whose daemon never started and that proved zero active chats.
const MODERN_SERVER_UNCOUNTED_ZERO_CHATS: OrcadTerminalCensus = {
  ...OLDER_SERVER_UNCOUNTED,
  inProcessSessions: 0,
  chatSessions: 0
}

function planWith(
  force: ReturnType<typeof managedOrcadUpdateForce>,
  census: OrcadTerminalCensus = OLDER_SERVER_UNCOUNTED
) {
  return planOrcadUpdate({
    record: { ...emptyOrcadActivationRecord(), active: 'v1' },
    candidateVersion: 'v2',
    census,
    candidateDaemonProtocol: CURRENT_ORCAD_DAEMON_PROTOCOL,
    // The candidate proved no daemon alive: the only terminals left run inside orcad.
    hostDaemonProtocols: [],
    force
  })
}

describe('managedOrcadUpdateForce', () => {
  it('keeps a bare force (CLI --force) deferring over uncounted terminals and uncounted chats', () => {
    const force = managedOrcadUpdateForce({ force: true })
    expect(force).toBe('live-terminals')
    expect(planWith(force, MODERN_SERVER_UNCOUNTED_ZERO_CHATS)).toMatchObject({
      action: 'defer',
      code: 'orcad_update_daemon_protocol_unverifiable',
      forceable: true
    })
    // Older servers without chat counts defer on unknown chats without offering terminal-only force.
    const olderDecision = planWith(force, OLDER_SERVER_UNCOUNTED)
    expect(olderDecision).toMatchObject({
      action: 'defer',
      code: ORCAD_UPDATE_CHATS_UNCOUNTED_CODE
    })
    expect(olderDecision).not.toHaveProperty('forceable')
  })

  it('lets a confirmed full force (CLI --force --yes) pass once no daemon is alive', () => {
    const force = managedOrcadUpdateForce({ force: true, endInProcessTerminals: true })
    expect(force).toBe(true)
    expect(planWith(force)).toMatchObject({ action: 'proceed', preservesLiveDaemon: false })
  })

  it('ignores the confirmation without force', () => {
    expect(managedOrcadUpdateForce({ force: false, endInProcessTerminals: true })).toBe(false)
    expect(managedOrcadUpdateForce({ endInProcessTerminals: true })).toBeUndefined()
  })

  it('keeps desktop Update anyway strictly terminal-only and never escalates to unrestricted full force', () => {
    const uncountedForce = managedOrcadUpdateForce({
      force: true,
      pastLiveTerminals: { incumbentVersion: 'v1', uncounted: true }
    })
    expect(uncountedForce).toBe('uncounted-terminals')
    expect(managedOrcadUpdateForce({ pastLiveTerminals: { incumbentVersion: 'v1' } })).toBe(
      'live-terminals'
    )
    // Terminal-only uncounted confirmation passes when chats are proven 0 and no daemon runs.
    expect(planWith(uncountedForce, MODERN_SERVER_UNCOUNTED_ZERO_CHATS)).toMatchObject({
      action: 'proceed',
      preservesLiveDaemon: false
    })
    // Terminal-only uncounted confirmation CANNOT bypass active chats or unknown chat counts.
    expect(
      planWith(uncountedForce, { ...MODERN_SERVER_UNCOUNTED_ZERO_CHATS, chatSessions: 1 })
    ).toMatchObject({
      action: 'defer',
      code: ORCAD_UPDATE_CHATS_RUNNING_CODE
    })
    expect(planWith(uncountedForce, OLDER_SERVER_UNCOUNTED)).toMatchObject({
      action: 'defer',
      code: ORCAD_UPDATE_CHATS_UNCOUNTED_CODE
    })
    expect(
      planWith(uncountedForce, {
        liveSessions: 0,
        startedSinceActivation: 0,
        daemonProtocolVersion: CURRENT_ORCAD_DAEMON_PROTOCOL.protocolVersion,
        inProcessSessions: 0,
        liveRelays: 0,
        chatSessions: 1,
        answered: true
      })
    ).toMatchObject({
      action: 'defer',
      code: ORCAD_UPDATE_CHATS_RUNNING_CODE
    })
  })
})
