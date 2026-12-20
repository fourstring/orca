import { expect, it, vi } from 'vitest'
import type { AgentSessionOptionsResult } from '../protocol/agent-session-options-result'
import { structuredAgentSessionSeedCatalog } from '../model-catalog/structured-agent-session-seed-catalog'
import { createStructuredSessionSelectionController } from '../selection/structured-agent-session-selection-operations'
import {
  applyStructuredAgentSessionModelCatalog,
  applyStructuredAgentSessionOptions,
  createStructuredAgentSessionOptionState
} from '../structured-agent-session-options'
import {
  structuredAgentSessionMessageSendControl,
  structuredAgentSessionOptionView
} from '../view/structured-agent-session-option-view'
import { createStructuredAgentSessionOptionsReadOwner } from './structured-agent-session-options-read-owner'

it('hides canSwitchAccount after a failed options read until the next accepted read', async () => {
  vi.useFakeTimers()
  const seed = () => createStructuredAgentSessionOptionState('claude')
  const reader = createStructuredAgentSessionOptionsReadOwner(seed())
  const owner = ['claude', 'session-a']
  const recovered: AgentSessionOptionsResult = {
    models: [],
    current: {},
    acceptsImages: true,
    canSwitchAccount: true
  }
  let unavailable = false
  const detach = reader.attach({
    owner,
    reset: [],
    sessionId: 'session-a',
    fence: 1,
    seed,
    controller: createStructuredSessionSelectionController(() => {}),
    eligible: true,
    optionCatalog: null,
    newLaunch: false,
    coherentCatalog: false,
    authority: () => 'host',
    isCurrent: () => true,
    request: async () => {
      if (unavailable) {
        throw new Error('options unavailable')
      }
      return structuredClone(recovered)
    }
  })
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(reader.supportFor(owner)?.result.canSwitchAccount).toBe(true)

    unavailable = true
    reader.invalidate()
    await vi.advanceTimersByTimeAsync(0)
    expect(reader.supportFor(owner)?.result).toMatchObject({
      canSwitchAccount: false,
      acceptsImages: true
    })

    unavailable = false
    await vi.runAllTimersAsync()
    expect(reader.supportFor(owner)?.result.canSwitchAccount).toBe(true)
  } finally {
    detach()
    vi.useRealTimers()
  }
})

it('omits authoritative selection after markAway until the next options answer, forwarding only local picks', async () => {
  vi.useFakeTimers()
  const antigravityCatalog = structuredAgentSessionSeedCatalog('antigravity')
  const claudeCatalog = structuredAgentSessionSeedCatalog('claude')
  const answer: AgentSessionOptionsResult = {
    models: [],
    current: {
      effort: 'xhigh',
      acceptedInputSources: { effort: 'saved' },
      defaulted: []
    },
    acceptsImages: true
  }
  const seed = () => createStructuredAgentSessionOptionState('antigravity', antigravityCatalog)
  const reader = createStructuredAgentSessionOptionsReadOwner(
    applyStructuredAgentSessionOptions(seed(), antigravityCatalog, answer, { newLaunch: false })
  )

  expect(
    structuredAgentSessionMessageSendControl(
      structuredAgentSessionOptionView(reader.optionStateRef.current, undefined, {}),
      false
    )
  ).toEqual({ selection: { effort: 'xhigh' } })

  reader.markAway()
  expect(
    structuredAgentSessionMessageSendControl(
      structuredAgentSessionOptionView(reader.optionStateRef.current, undefined, {}),
      false
    )
  ).toEqual({})
  expect(
    structuredAgentSessionMessageSendControl(
      structuredAgentSessionOptionView(reader.optionStateRef.current, undefined, {
        effort: 'medium'
      }),
      false
    )
  ).toEqual({ options: { effort: 'medium' } })

  // Unpicked policy defaults (e.g. Claude fastMode=false from catalog load) must not ship as options.
  const claudeWithCatalog = applyStructuredAgentSessionModelCatalog(
    createStructuredAgentSessionOptionState('claude', claudeCatalog),
    claudeCatalog,
    {
      origin: 'probe',
      models: [
        {
          id: 'claude-sonnet-4-6',
          label: 'Sonnet 4.6',
          isDefault: true,
          efforts: [],
          supportsFastMode: true
        }
      ],
      fastModeSupport: { supported: true },
      fetchedAt: 1
    },
    { newLaunch: false }
  )
  expect(
    structuredAgentSessionMessageSendControl(
      structuredAgentSessionOptionView(claudeWithCatalog, undefined, {}),
      false
    )
  ).toEqual({})

  const detach = reader.attach({
    owner: ['antigravity', 'session-1'],
    reset: [],
    sessionId: 'session-1',
    fence: 1,
    seed,
    controller: createStructuredSessionSelectionController(() => {}),
    eligible: true,
    optionCatalog: antigravityCatalog,
    newLaunch: false,
    coherentCatalog: false,
    authority: () => 'host',
    isCurrent: () => true,
    request: async () => structuredClone(answer)
  })
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(
      structuredAgentSessionMessageSendControl(
        structuredAgentSessionOptionView(reader.optionStateRef.current, undefined, {}),
        false
      )
    ).toEqual({ selection: { effort: 'xhigh' } })
  } finally {
    detach()
    vi.useRealTimers()
  }
})

it('re-reads options under coherentCatalog when a settled catalog resolves unknown forkSupport', async () => {
  vi.useFakeTimers()
  const seed = () => createStructuredAgentSessionOptionState('antigravity')
  const reader = createStructuredAgentSessionOptionsReadOwner(seed())
  const owner = ['antigravity', 'session-fork-reread']
  let currentForkSupport: AgentSessionOptionsResult['forkSupport'] = 'unknown'
  let calls = 0
  const detach = reader.attach({
    owner,
    reset: [],
    sessionId: 'session-fork-reread',
    fence: 1,
    seed,
    controller: createStructuredSessionSelectionController(() => {}),
    eligible: true,
    optionCatalog: structuredAgentSessionSeedCatalog('antigravity'),
    newLaunch: false,
    coherentCatalog: true,
    authority: () => 'host',
    isCurrent: () => true,
    request: async () => {
      calls++
      return { models: [], current: {}, forkSupport: currentForkSupport }
    }
  })
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(1)
    expect(reader.supportFor(owner)?.result.forkSupport).toBe('unknown')

    // Settled catalog with observed forkSupport triggers an authoritative options re-read.
    currentForkSupport = 'supported'
    reader.receiveCatalog(
      {
        origin: 'probe',
        fetchedAt: 10,
        models: [],
        forkSupport: 'supported'
      },
      'settled'
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(2)
    expect(reader.supportFor(owner)?.result.forkSupport).toBe('supported')

    // Duplicate settled catalog matching current forkSupport does not loop.
    reader.receiveCatalog(
      {
        origin: 'probe',
        fetchedAt: 10,
        models: [],
        forkSupport: 'supported'
      },
      'settled'
    )
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(2)
  } finally {
    detach()
    vi.useRealTimers()
  }
})

it('re-reads options once when a settled catalog forkSupport lands before an in-flight options read answers unknown', async () => {
  vi.useFakeTimers()
  const seed = () => createStructuredAgentSessionOptionState('antigravity')
  const reader = createStructuredAgentSessionOptionsReadOwner(seed())
  const owner = ['antigravity', 'session-fork-race']
  const firstReply = Promise.withResolvers<AgentSessionOptionsResult>()
  let calls = 0
  const detach = reader.attach({
    owner,
    reset: [],
    sessionId: 'session-fork-race',
    fence: 1,
    seed,
    controller: createStructuredSessionSelectionController(() => {}),
    eligible: true,
    optionCatalog: structuredAgentSessionSeedCatalog('antigravity'),
    newLaunch: false,
    coherentCatalog: true,
    authority: () => 'host',
    isCurrent: () => true,
    request: async () => {
      calls++
      if (calls === 1) {
        return firstReply.promise
      }
      return { models: [], current: {}, forkSupport: 'supported' }
    }
  })
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(1)
    // Catalog arrives while the initial options request is still in-flight.
    reader.receiveCatalog(
      {
        origin: 'probe',
        fetchedAt: 20,
        models: [],
        forkSupport: 'supported'
      },
      'demand'
    )
    firstReply.resolve({ models: [], current: {}, forkSupport: 'unknown' })
    await vi.advanceTimersByTimeAsync(0)
    expect(calls).toBe(2)
    expect(reader.supportFor(owner)?.result.forkSupport).toBe('supported')
  } finally {
    detach()
    vi.useRealTimers()
  }
})
