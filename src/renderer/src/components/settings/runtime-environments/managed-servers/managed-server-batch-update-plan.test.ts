import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  OrcadManagedDeployResult,
  OrcadManagedRuntimeStatus
} from '../../../../../../shared/remote-runtime/orcad-lifecycle/orcad-managed-runtime'
import { ORCAD_HOST_NEWER_DEFERRAL_CODE } from '../../../../../../shared/remote-runtime/wsl-hosts/wsl-host-types'
import { publicRuntimeEnvironment } from '@/runtime/rpc/testing/paired-runtime-environment-test-fixture'
import {
  assessManagedServerForBatchUpdate,
  buildManagedBatchUpdateRequest,
  classifyManagedBatchDeployResult,
  summarizeManagedBatchLiveTerminals,
  summarizeManagedBatchOutcome
} from './managed-server-batch-update-plan'
import { runManagedServerBatchUpdate } from './managed-server-batch-update-runner'
import {
  resetManagedServerStatusStoreForTests,
  useManagedServerStatusStore
} from './managed-server-status-store'

function managedStatus(
  overrides: Partial<OrcadManagedRuntimeStatus> = {}
): OrcadManagedRuntimeStatus {
  return {
    environmentId: 'env-1',
    sshTargetId: 'ssh-1',
    activeVersion: '1.4.214+old',
    activeAppVersion: '1.4.214-custom.0.4.1',
    previousVersion: null,
    activatedAt: '2026-12-01T00:00:00.000Z',
    rollbackAvailable: false,
    recovery: null,
    terminals: {
      liveSessions: 0,
      startedSinceActivation: 0,
      daemonProtocolVersion: 3,
      inProcessSessions: 0,
      liveRelays: 0,
      answered: true
    },
    migration: null,
    deferredUpdate: null,
    availableUpdate: '1.4.214+new',
    ...overrides
  }
}

afterEach(() => {
  resetManagedServerStatusStoreForTests()
})

describe('managed server batch update plan', () => {
  it('marks deferred live-terminal hosts as update-available and blocks unsafe hosts', () => {
    const deferredWithTerminals = assessManagedServerForBatchUpdate({
      environmentId: 'srv-1',
      name: 'gpu-1',
      status: managedStatus({
        terminals: {
          liveSessions: 3,
          startedSinceActivation: 3,
          daemonProtocolVersion: 3,
          inProcessSessions: 0,
          liveRelays: 0,
          answered: true
        },
        deferredUpdate: {
          outcome: 'deferred',
          candidateVersion: '1.4.214+new',
          code: 'orcad_update_terminals_running',
          reason: '3 live terminals',
          forceable: true,
          deferredAt: '2026-12-01T01:00:00.000Z'
        }
      }),
      statusError: null,
      statusLoading: false
    })
    expect(deferredWithTerminals).toMatchObject({
      eligibility: 'update-available',
      selectable: true,
      defaultSelected: true,
      hasLiveSessions: true,
      runningTerminals: 3,
      uncountedTerminals: false
    })

    const inProcess = assessManagedServerForBatchUpdate({
      environmentId: 'srv-2',
      name: 'gpu-2',
      status: managedStatus({
        terminals: {
          liveSessions: 1,
          startedSinceActivation: 1,
          daemonProtocolVersion: null,
          inProcessSessions: 1,
          liveRelays: 0,
          answered: true
        }
      }),
      statusError: null,
      statusLoading: false
    })
    expect(inProcess).toMatchObject({
      eligibility: 'in-process-terminals',
      selectable: false,
      defaultSelected: false
    })

    const hostNewer = assessManagedServerForBatchUpdate({
      environmentId: 'srv-3',
      name: 'gpu-3',
      status: managedStatus({
        availableUpdate: null,
        deferredUpdate: {
          outcome: 'deferred',
          candidateVersion: '1.4.214+new',
          code: ORCAD_HOST_NEWER_DEFERRAL_CODE,
          reason: 'Host newer',
          deferredAt: '2026-12-01T01:00:00.000Z'
        }
      }),
      statusError: null,
      statusLoading: false
    })
    expect(hostNewer).toMatchObject({
      eligibility: 'host-newer',
      selectable: false,
      defaultSelected: false
    })

    const recovering = assessManagedServerForBatchUpdate({
      environmentId: 'srv-4',
      name: 'gpu-4',
      status: managedStatus({
        recovery: {
          operation: 'activate',
          phase: 'prepared',
          version: '1.4.214+new',
          startedAt: '2026-12-01T01:00:00.000Z'
        }
      }),
      statusError: null,
      statusLoading: false
    })
    expect(recovering).toMatchObject({
      eligibility: 'recovery-required',
      selectable: false,
      defaultSelected: false
    })
  })

  it('binds pastLiveTerminals per confirmed busy host and never extends consent to idle or uncounted hosts', () => {
    const busyStatus = managedStatus({
      activeVersion: '1.4.214+old',
      terminals: {
        liveSessions: 2,
        startedSinceActivation: 2,
        daemonProtocolVersion: 3,
        inProcessSessions: 0,
        liveRelays: 0,
        answered: true
      }
    })
    const idleStatus = managedStatus({
      activeVersion: '1.4.214+old',
      terminals: {
        liveSessions: 0,
        startedSinceActivation: 0,
        daemonProtocolVersion: 3,
        inProcessSessions: 0,
        liveRelays: 0,
        answered: true
      }
    })
    const confirmed = new Set(['srv-1'])
    expect(buildManagedBatchUpdateRequest('srv-1', busyStatus, confirmed)).toEqual({
      selector: 'srv-1',
      pastLiveTerminals: { incumbentVersion: '1.4.214+old' }
    })
    expect(buildManagedBatchUpdateRequest('srv-1', busyStatus, new Set())).toEqual({
      selector: 'srv-1'
    })
    // A previously idle host never gets pastLiveTerminals, even if listed in the confirmed set.
    expect(buildManagedBatchUpdateRequest('srv-idle', idleStatus, confirmed)).toEqual({
      selector: 'srv-idle'
    })
    expect(buildManagedBatchUpdateRequest('srv-idle', idleStatus, new Set(['srv-idle']))).toEqual({
      selector: 'srv-idle'
    })

    const uncountedStatus = managedStatus({
      activeVersion: '1.4.214+old',
      terminals: {
        liveSessions: null,
        startedSinceActivation: null,
        daemonProtocolVersion: null,
        liveRelays: 0,
        answered: true
      }
    })
    expect(buildManagedBatchUpdateRequest('srv-2', uncountedStatus, new Set(['srv-2']))).toEqual({
      selector: 'srv-2'
    })
    expect(
      buildManagedBatchUpdateRequest(
        'srv-3',
        managedStatus({ activeVersion: null }),
        new Set(['srv-3'])
      )
    ).toEqual({
      selector: 'srv-3'
    })
  })

  it('classifies forceable deferrals and summarizes live terminals across selected servers', () => {
    const uncountedDeferral: OrcadManagedDeployResult = {
      outcome: 'deferred',
      candidateVersion: '1.4.214+new',
      code: 'orcad_update_terminal_census_unavailable',
      reason: 'No daemon answered',
      forceable: true
    }
    expect(classifyManagedBatchDeployResult(uncountedDeferral, '1.4.214+old')).toMatchObject({
      phase: 'deferred',
      forceableConfirmation: { incumbentVersion: '1.4.214+old', uncounted: true }
    })

    const assessments = [
      assessManagedServerForBatchUpdate({
        environmentId: 'a',
        name: 'a',
        status: managedStatus({
          terminals: {
            liveSessions: 2,
            startedSinceActivation: 2,
            daemonProtocolVersion: 3,
            inProcessSessions: 0,
            liveRelays: 0,
            answered: true
          }
        }),
        statusError: null,
        statusLoading: false
      }),
      assessManagedServerForBatchUpdate({
        environmentId: 'b',
        name: 'b',
        status: managedStatus({
          terminals: {
            liveSessions: 4,
            startedSinceActivation: 4,
            daemonProtocolVersion: 3,
            inProcessSessions: 0,
            liveRelays: 1,
            answered: true
          }
        }),
        statusError: null,
        statusLoading: false
      })
    ]
    expect(summarizeManagedBatchLiveTerminals(assessments, new Set(['a', 'b']))).toEqual({
      serversWithLiveSessions: 2,
      totalRunningTerminals: 5,
      totalLiveSessions: 6,
      uncountedServers: 0
    })
  })

  it('isolates per-host failures during batch execution and blocks overlapping runs', async () => {
    const s1 = managedStatus({
      environmentId: 'srv-1',
      activeVersion: '1.4.214+old',
      terminals: {
        liveSessions: 2,
        startedSinceActivation: 2,
        daemonProtocolVersion: 3,
        inProcessSessions: 0,
        liveRelays: 0,
        answered: true
      }
    })
    const s2 = managedStatus({ environmentId: 'srv-2', activeVersion: '1.4.214+old' })
    const s3 = managedStatus({
      environmentId: 'srv-3',
      activeVersion: '1.4.214+old',
      terminals: {
        liveSessions: null,
        startedSinceActivation: null,
        daemonProtocolVersion: null,
        liveRelays: 0,
        answered: true
      }
    })

    const update = vi.fn(
      async (args: {
        selector: string
        pastLiveTerminals?: unknown
      }): Promise<OrcadManagedDeployResult> => {
        if (args.selector === 'srv-1') {
          return {
            outcome: 'updated',
            environment: publicRuntimeEnvironment({ id: 'srv-1' }),
            activeVersion: '1.4.214+new'
          }
        }
        if (args.selector === 'srv-2') {
          throw new Error('SSH connection reset')
        }
        return {
          outcome: 'deferred',
          candidateVersion: '1.4.214+new',
          code: 'orcad_update_terminal_census_unavailable',
          reason: 'Uncounted',
          forceable: true
        }
      }
    )
    const getStatus = vi.fn(async ({ selector }: { selector: string }) =>
      managedStatus({
        environmentId: selector,
        activeVersion: selector === 'srv-1' ? '1.4.214+new' : '1.4.214+old',
        availableUpdate: selector === 'srv-1' ? null : '1.4.214+new'
      })
    )
    const onChanged = vi.fn()

    const firstRun = runManagedServerBatchUpdate({
      api: { getStatus, update },
      targets: [
        { environmentId: 'srv-1', status: s1 },
        { environmentId: 'srv-2', status: s2 },
        { environmentId: 'srv-3', status: s3 }
      ],
      confirmedLiveTerminalIds: new Set(['srv-1']),
      onChanged
    })

    // An overlapping batch call while running must be ignored.
    await runManagedServerBatchUpdate({
      api: { getStatus, update },
      targets: [{ environmentId: 'srv-1', status: s1 }],
      confirmedLiveTerminalIds: new Set(['srv-1']),
      onChanged
    })
    await firstRun

    expect(update).toHaveBeenCalledTimes(3)
    expect(update).toHaveBeenCalledWith({
      selector: 'srv-1',
      pastLiveTerminals: { incumbentVersion: '1.4.214+old' }
    })
    expect(update).toHaveBeenCalledWith({ selector: 'srv-2' })
    expect(update).toHaveBeenCalledWith({ selector: 'srv-3' })
    expect(onChanged).toHaveBeenCalledTimes(1)

    const { batch } = useManagedServerStatusStore.getState()
    expect(batch.running).toBe(false)
    expect(summarizeManagedBatchOutcome(batch.items, batch.targetIds)).toEqual({
      total: 3,
      completed: 3,
      inFlight: 0,
      updated: 1,
      alreadyCurrent: 0,
      deferred: 1,
      failed: 1
    })
    expect(batch.items['srv-3']?.forceableConfirmation).toEqual({
      incumbentVersion: '1.4.214+old',
      uncounted: true
    })
  })

  it('defers a previously idle host that becomes busy before execution instead of inheriting another host consent', async () => {
    const busyA = managedStatus({
      environmentId: 'host-a',
      activeVersion: '1.4.214+old',
      terminals: {
        liveSessions: 2,
        startedSinceActivation: 2,
        daemonProtocolVersion: 3,
        inProcessSessions: 0,
        liveRelays: 0,
        answered: true
      }
    })
    const idleB = managedStatus({
      environmentId: 'host-b',
      activeVersion: '1.4.214+old',
      terminals: {
        liveSessions: 0,
        startedSinceActivation: 0,
        daemonProtocolVersion: 3,
        inProcessSessions: 0,
        liveRelays: 0,
        answered: true
      }
    })

    const update = vi.fn(
      async (args: {
        selector: string
        pastLiveTerminals?: unknown
      }): Promise<OrcadManagedDeployResult> => {
        if (args.selector === 'host-a') {
          return {
            outcome: 'updated',
            environment: publicRuntimeEnvironment({ id: 'host-a' }),
            activeVersion: '1.4.214+new'
          }
        }
        // Simulate a compatible terminal starting on host-b after batch confirmation.
        return {
          outcome: 'deferred',
          candidateVersion: '1.4.214+new',
          code: 'orcad_update_terminals_running',
          reason: '1 live terminal',
          forceable: true,
          liveTerminals: 1
        }
      }
    )
    const getStatus = vi.fn(async ({ selector }: { selector: string }) =>
      managedStatus({ environmentId: selector, activeVersion: '1.4.214+old' })
    )
    const onChanged = vi.fn()

    await runManagedServerBatchUpdate({
      api: { getStatus, update },
      targets: [
        { environmentId: 'host-a', status: busyA },
        { environmentId: 'host-b', status: idleB }
      ],
      confirmedLiveTerminalIds: new Set(['host-a']),
      onChanged
    })

    expect(update).toHaveBeenCalledWith({
      selector: 'host-a',
      pastLiveTerminals: { incumbentVersion: '1.4.214+old' }
    })
    expect(update).toHaveBeenCalledWith({ selector: 'host-b' })

    const { batch } = useManagedServerStatusStore.getState()
    expect(batch.items['host-a']?.phase).toBe('updated')
    expect(batch.items['host-b']).toMatchObject({
      phase: 'deferred',
      forceableConfirmation: { incumbentVersion: '1.4.214+old' }
    })
  })

  it('never offers terminal-only force or auto-selects hosts with active or deferred chats', () => {
    const chatHost = managedStatus({
      environmentId: 'chat-1',
      activeVersion: '1.4.214+old',
      terminals: {
        liveSessions: 2,
        startedSinceActivation: 2,
        daemonProtocolVersion: 3,
        inProcessSessions: 0,
        liveRelays: 0,
        chatSessions: 1,
        answered: true
      }
    })
    const assessed = assessManagedServerForBatchUpdate({
      environmentId: 'chat-1',
      name: 'chat-box',
      status: chatHost,
      statusError: null,
      statusLoading: false
    })
    expect(assessed).toMatchObject({
      eligibility: 'update-available',
      hasActiveChats: true,
      defaultSelected: false
    })
    expect(buildManagedBatchUpdateRequest('chat-1', chatHost, new Set(['chat-1']))).toEqual({
      selector: 'chat-1'
    })

    expect(
      classifyManagedBatchDeployResult(
        {
          outcome: 'deferred',
          candidateVersion: '1.4.214+new',
          code: 'orcad_update_chats_running',
          reason: '1 chat runs',
          forceable: false
        },
        '1.4.214+old'
      )
    ).toMatchObject({
      phase: 'deferred',
      forceableConfirmation: null
    })
  })
})
