import { describe, expect, it } from 'vitest'
import {
  REMOTE_UPDATE_CHATS_RUNNING_ERROR,
  REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR
} from '../../../../../src/shared/remote-runtime/host-catalog/remote-server-update'
import type { RemoteServerUpdateEntry } from '../../../../../src/shared/remote-runtime/host-updates/remote-server-update-entry'
import {
  impactAfterChatRefusal,
  isChatRefusal,
  isRestartImpactBlocked,
  isRunningChatRefusal,
  isUnconfirmableChatRefusal,
  newlyAddedChatIds,
  restartImpactShown,
  unconfirmableActiveChatCount,
  verifiedConfirmedChatIds,
  type HostOrcaRestartImpact
} from './host-orca-restart-impact'

const ready = (ids: {
  chats?: string[]
  ptys?: string[]
  ssh?: string[]
  unconfirmable?: number
  addedChatIds?: string[]
  confirmationNotAccepted?: true
  unconfirmableRefusal?: true
}): Extract<HostOrcaRestartImpact, { state: 'ready' }> => ({
  state: 'ready',
  impact: {
    chats: (ids.chats ?? []).map((sessionId) => ({
      sessionId,
      agent: null,
      worktreeId: null,
      title: null
    })),
    ...(ids.unconfirmable !== undefined ? { unconfirmableActiveChatCount: ids.unconfirmable } : {}),
    terminalPtyIds: ids.ptys ?? [],
    plainSshTerminals: (ids.ssh ?? []).map((targetId) => ({ targetId, label: null }))
  },
  ...(ids.addedChatIds ? { addedChatIds: ids.addedChatIds } : {}),
  ...(ids.confirmationNotAccepted ? { confirmationNotAccepted: true } : {}),
  ...(ids.unconfirmableRefusal ? { unconfirmableRefusal: true } : {})
})

const baseEntry = (overrides: Partial<RemoteServerUpdateEntry>): RemoteServerUpdateEntry => ({
  environmentId: 'h1',
  name: 'Server',
  phase: 'downloaded',
  currentVersion: '1.0.0',
  targetVersion: '2.0.0',
  progress: null,
  runtimeId: 'r1',
  liveTabCount: 0,
  liveLeafCount: 0,
  support: null,
  error: null,
  ...overrides
})

describe('restartImpactShown', () => {
  it('accepts the restart only when everything that would stop was on the confirm', () => {
    const shown = ready({ chats: ['c1'], ssh: ['prod'] })
    expect(restartImpactShown(shown, ready({ chats: ['c1'] }))).toBe(true)
    expect(restartImpactShown(shown, ready({ chats: ['c1'], ssh: ['prod'] }))).toBe(true)
    // A plain SSH terminal opened after the confirm was read must be shown before restarting.
    expect(restartImpactShown(shown, ready({ chats: ['c1'], ssh: ['prod', 'staging'] }))).toBe(
      false
    )
    expect(restartImpactShown(ready({}), ready({ ptys: ['p1'] }))).toBe(false)
    // In-process terminals are shown as a count, so one swapped for another is still what was shown.
    expect(restartImpactShown(ready({ ptys: ['p1'] }), ready({ ptys: ['p2'] }))).toBe(true)
    // A host that stopped answering can't be confirmed against a list it gave earlier.
    expect(restartImpactShown(shown, { state: 'unknown' })).toBe(false)
    expect(restartImpactShown({ state: 'unknown' }, ready({ ssh: ['prod'] }))).toBe(true)
    // Newly discovered visible chats after an unknown impact must be shown rather than auto-confirmed.
    expect(restartImpactShown({ state: 'unknown' }, ready({ chats: ['c1'] }))).toBe(false)
    // Unconfirmable sessions or unaccepted confirmations require re-checking first, never auto-restarting.
    expect(restartImpactShown(shown, ready({ chats: ['c1'], unconfirmable: 1 }))).toBe(false)
    expect(restartImpactShown(ready({ unconfirmable: 1 }), ready({}))).toBe(false)
    expect(restartImpactShown(ready({ unconfirmableRefusal: true }), ready({}))).toBe(false)
    expect(
      restartImpactShown(ready({ chats: ['c1'], confirmationNotAccepted: true }), ready({}))
    ).toBe(false)
    expect(restartImpactShown({ state: 'unknown', unconfirmableRefusal: true }, ready({}))).toBe(
      false
    )
    expect(restartImpactShown({ state: 'unknown' }, ready({ unconfirmable: 1 }))).toBe(false)
    expect(restartImpactShown(null, ready({}))).toBe(false)
    // Once a refreshed list highlighting newly added chats was shown, confirming that exact list passes.
    expect(
      restartImpactShown(
        ready({ chats: ['1', '2', '3', '4', '6'], addedChatIds: ['6'] }),
        ready({ chats: ['1', '2', '3', '4', '6'] })
      )
    ).toBe(true)
  })
})

describe('verifiedConfirmedChatIds and newlyAddedChatIds', () => {
  it('returns only user-confirmed chat IDs that are still running and identifies newly added chats', () => {
    expect(
      verifiedConfirmedChatIds(ready({ chats: ['c1', 'c2'] }), ready({ chats: ['c1'] }))
    ).toEqual(['c1'])
    expect(
      verifiedConfirmedChatIds(ready({ chats: ['c1'] }), ready({ chats: ['c1', 'c2'] }))
    ).toEqual(['c1'])
    expect(verifiedConfirmedChatIds({ state: 'unknown' }, ready({ chats: ['c1'] }))).toEqual([])
    expect(
      verifiedConfirmedChatIds(ready({ chats: ['c1'] }), ready({ chats: ['c1'], unconfirmable: 1 }))
    ).toEqual([])
    expect(
      verifiedConfirmedChatIds(
        ready({ chats: ['c1'], confirmationNotAccepted: true }),
        ready({ chats: ['c1'] })
      )
    ).toEqual([])
    expect(
      newlyAddedChatIds(
        ready({ chats: ['1', '2', '3', '4', '5'] }),
        ready({ chats: ['1', '2', '3', '4', '6'] })
      )
    ).toEqual(['6'])
    expect(newlyAddedChatIds({ state: 'unknown' }, ready({ chats: ['c1'] }))).toEqual(['c1'])
  })
})

describe('chat refusal classification and impactAfterChatRefusal (R34, R43, R44)', () => {
  it('classifies both held (available) and failed chat refusals without catching unrelated failures', () => {
    const heldUnconfirmable = baseEntry({
      phase: 'available',
      activeChatCount: 1,
      unconfirmableActiveChatCount: 1,
      error: REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR
    })
    const heldRunning = baseEntry({
      phase: 'available',
      activeChatCount: 2,
      confirmActiveChatIds: ['c1', 'c2'],
      error: REMOTE_UPDATE_CHATS_RUNNING_ERROR
    })
    const failedRunning = baseEntry({
      phase: 'failed',
      error: REMOTE_UPDATE_CHATS_RUNNING_ERROR
    })
    const uncountedFailure = baseEntry({
      phase: 'failed',
      error: 'remote_update_chats_uncounted'
    })

    expect(isUnconfirmableChatRefusal(heldUnconfirmable)).toBe(true)
    expect(isChatRefusal(heldUnconfirmable)).toBe(true)
    expect(isRunningChatRefusal(heldRunning)).toBe(true)
    expect(isChatRefusal(heldRunning)).toBe(true)
    expect(isRunningChatRefusal(failedRunning)).toBe(true)
    expect(isChatRefusal(failedRunning)).toBe(true)
    expect(isChatRefusal(uncountedFailure)).toBe(false)
  })

  it('keeps real unconfirmable counts on R34 refusal and stays stop-first without fabricating a count when count clears', () => {
    const heldUnconfirmable = baseEntry({
      phase: 'available',
      activeChatCount: 2,
      unconfirmableActiveChatCount: 1,
      error: REMOTE_UPDATE_CHATS_UNCONFIRMABLE_ERROR
    })
    const withCount = impactAfterChatRefusal(
      ready({ chats: ['visible'], unconfirmable: 1 }),
      heldUnconfirmable,
      ['visible'],
      ready({ chats: ['visible'], unconfirmable: 0 })
    )
    expect(withCount.state).toBe('ready')
    if (withCount.state === 'ready') {
      expect(unconfirmableActiveChatCount(withCount.impact)).toBe(1)
      expect(withCount.unconfirmableRefusal).toBeUndefined()
      expect(withCount.confirmationNotAccepted).toBeUndefined()
    }
    expect(isRestartImpactBlocked(withCount)).toBe(true)

    const clearedRace = impactAfterChatRefusal(
      ready({ chats: ['visible'], unconfirmable: 0 }),
      heldUnconfirmable,
      ['visible'],
      ready({ chats: ['visible'], unconfirmable: 0 })
    )
    expect(clearedRace.state).toBe('ready')
    if (clearedRace.state === 'ready') {
      expect(unconfirmableActiveChatCount(clearedRace.impact)).toBe(0)
      expect(clearedRace.unconfirmableRefusal).toBe(true)
    }
    expect(isRestartImpactBlocked(clearedRace)).toBe(true)
  })

  it('surfaces confirmationNotAccepted instead of fabricating unconfirmableActiveChatCount=1 when all visible chats were already confirmed (R44)', () => {
    const failedRunning = baseEntry({
      phase: 'failed',
      error: REMOTE_UPDATE_CHATS_RUNNING_ERROR
    })
    const result = impactAfterChatRefusal(
      ready({ chats: ['visible'], unconfirmable: 0 }),
      failedRunning,
      ['visible'],
      ready({ chats: ['visible'], unconfirmable: 0 })
    )
    expect(result.state).toBe('ready')
    if (result.state === 'ready') {
      expect(result.impact.unconfirmableActiveChatCount).toBe(0)
      expect(unconfirmableActiveChatCount(result.impact)).toBe(0)
      expect(result.confirmationNotAccepted).toBe(true)
      expect(result.unconfirmableRefusal).toBeUndefined()
    }
    expect(isRestartImpactBlocked(result)).toBe(true)
  })

  it('highlights newly added chats on late chat-swap refusal without marking confirmationNotAccepted (R43)', () => {
    const failedRunning = baseEntry({
      phase: 'failed',
      error: REMOTE_UPDATE_CHATS_RUNNING_ERROR
    })
    const result = impactAfterChatRefusal(
      ready({ chats: ['1', '2', '3', '4', '6'], unconfirmable: 0 }),
      failedRunning,
      ['1', '2', '3', '4', '5'],
      ready({ chats: ['1', '2', '3', '4', '5'], unconfirmable: 0 })
    )
    expect(result.state).toBe('ready')
    if (result.state === 'ready') {
      expect(result.addedChatIds).toEqual(['6'])
      expect(result.confirmationNotAccepted).toBeUndefined()
      expect(unconfirmableActiveChatCount(result.impact)).toBe(0)
    }
    expect(isRestartImpactBlocked(result)).toBe(false)
  })
})
