import { describe, expect, it } from 'vitest'
import { restartImpactShown, verifiedConfirmedChatIds } from './host-orca-restart-impact'

const ready = (ids: {
  chats?: string[]
  ptys?: string[]
  ssh?: string[]
  unconfirmable?: number
}) =>
  ({
    state: 'ready',
    impact: {
      chats: (ids.chats ?? []).map((sessionId) => ({
        sessionId,
        agent: null,
        worktreeId: null,
        title: null
      })),
      ...(ids.unconfirmable !== undefined
        ? { unconfirmableActiveChatCount: ids.unconfirmable }
        : {}),
      terminalPtyIds: ids.ptys ?? [],
      plainSshTerminals: (ids.ssh ?? []).map((targetId) => ({ targetId, label: null }))
    }
  }) as const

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
    // Unconfirmable active sessions block restarting whether they were already shown or just appeared.
    expect(restartImpactShown(shown, ready({ chats: ['c1'], unconfirmable: 1 }))).toBe(false)
    expect(restartImpactShown(ready({ unconfirmable: 1 }), ready({}))).toBe(false)
    expect(restartImpactShown({ state: 'unknown' }, ready({ unconfirmable: 1 }))).toBe(false)
    expect(restartImpactShown(null, ready({}))).toBe(false)
  })
})

describe('verifiedConfirmedChatIds', () => {
  it('returns only user-confirmed chat IDs that are still running and never fabricates unseen or unconfirmable IDs', () => {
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
  })
})
