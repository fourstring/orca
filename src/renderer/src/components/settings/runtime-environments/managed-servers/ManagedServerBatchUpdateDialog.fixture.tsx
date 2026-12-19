import type { PublicKnownRuntimeEnvironment } from '../../../../../../shared/remote-runtime/host-catalog/runtime-environments'
import type { OrcadManagedRuntimeStatus } from '../../../../../../shared/remote-runtime/orcad-lifecycle/orcad-managed-runtime'
import { ORCAD_HOST_NEWER_DEFERRAL_CODE } from '../../../../../../shared/remote-runtime/wsl-hosts/wsl-host-types'
import { defineFixture } from '../../../../component-fixtures/component-fixture'
import { ManagedServerBatchUpdateDialog } from './ManagedServerBatchUpdateDialog'
import {
  useManagedServerStatusStore,
  type ManagedServerBatchRun,
  type ManagedServerStatusRecord
} from './managed-server-status-store'

function managedEnv(id: string, name: string): PublicKnownRuntimeEnvironment {
  return {
    id,
    name,
    createdAt: 1,
    updatedAt: 1,
    lastUsedAt: null,
    runtimeId: null,
    connectionDependency: 'ssh-tunnel',
    orcadDeployment: {
      kind: 'ssh',
      sshTargetId: `ssh-${id}`,
      sshTargetGeneration: 1,
      remotePort: 6768,
      localPort: 6768
    },
    endpoints: [
      { id: `${id}-ws`, kind: 'websocket', label: 'WebSocket', endpoint: 'ws://127.0.0.1:6768' }
    ],
    preferredEndpointId: `${id}-ws`
  }
}

function managedStatus(
  id: string,
  overrides: Partial<OrcadManagedRuntimeStatus> = {}
): OrcadManagedRuntimeStatus {
  return {
    environmentId: id,
    sshTargetId: `ssh-${id}`,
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

function record(
  status: OrcadManagedRuntimeStatus | null,
  statusError: string | null = null
): ManagedServerStatusRecord {
  return {
    status,
    statusError,
    statusLoading: false,
    checkedRevision: 1,
    rowBusy: null
  }
}

const EMPTY_BATCH: ManagedServerBatchRun = {
  running: false,
  targetIds: [],
  items: {}
}

function dialogFixture({
  environments,
  records,
  batch = EMPTY_BATCH
}: {
  environments: PublicKnownRuntimeEnvironment[]
  records: Record<string, ManagedServerStatusRecord>
  batch?: ManagedServerBatchRun
}): ReturnType<typeof defineFixture> {
  const api = {
    getStatus: async ({ selector }: { selector: string }) => {
      const entry = records[selector]
      if (!entry?.status) {
        throw new Error(entry?.statusError ?? 'SSH connection timed out')
      }
      return entry.status
    },
    update: async ({ selector }: { selector: string }) => ({
      outcome: 'updated' as const,
      environment: environments.find((env) => env.id === selector) ?? environments[0],
      activeVersion: '1.4.214+new'
    })
  }
  return defineFixture({
    width: 680,
    setup: () => {
      useManagedServerStatusStore.setState({
        records,
        batch,
        statusRevision: 1
      })
    },
    render: () => (
      <ManagedServerBatchUpdateDialog
        open
        api={api}
        environments={environments}
        sshTargets={[]}
        onOpenChange={() => {}}
        onChanged={() => {}}
      />
    )
  })
}

const fleet = [
  managedEnv('gpu-1', 'gpu-box-1'),
  managedEnv('gpu-2', 'gpu-box-2'),
  managedEnv('build-1', 'build-worker-1'),
  managedEnv('dev-1', 'dev-box-current')
]

const runningTerminalsRecords: Record<string, ManagedServerStatusRecord> = {
  'gpu-1': record(
    managedStatus('gpu-1', {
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
    })
  ),
  'gpu-2': record(
    managedStatus('gpu-2', {
      terminals: {
        liveSessions: 2,
        startedSinceActivation: 2,
        daemonProtocolVersion: 3,
        inProcessSessions: 0,
        liveRelays: 0,
        answered: true
      },
      deferredUpdate: {
        outcome: 'deferred',
        candidateVersion: '1.4.214+new',
        code: 'orcad_update_terminals_running',
        reason: '2 live terminals',
        forceable: true,
        deferredAt: '2026-12-01T01:00:00.000Z'
      }
    })
  ),
  'build-1': record(managedStatus('build-1')),
  'dev-1': record(
    managedStatus('dev-1', {
      activeVersion: '1.4.214+new',
      activeAppVersion: '1.4.214-custom.0.4.2',
      availableUpdate: null
    })
  )
}

export const withRunningTerminals = dialogFixture({
  environments: fleet,
  records: runningTerminalsRecords
})

const mixedEnvs = [
  managedEnv('gpu-1', 'gpu-box-1'),
  managedEnv('legacy-1', 'legacy-uncounted'),
  managedEnv('fallback-1', 'in-process-box'),
  managedEnv('recover-1', 'recover-box'),
  managedEnv('newer-1', 'newer-host'),
  managedEnv('offline-1', 'offline-host')
]

export const mixedStates = dialogFixture({
  environments: mixedEnvs,
  records: {
    'gpu-1': runningTerminalsRecords['gpu-1'],
    'legacy-1': record(
      managedStatus('legacy-1', {
        terminals: {
          liveSessions: null,
          startedSinceActivation: null,
          daemonProtocolVersion: null,
          liveRelays: 0,
          answered: true
        }
      })
    ),
    'fallback-1': record(
      managedStatus('fallback-1', {
        terminals: {
          liveSessions: 2,
          startedSinceActivation: 2,
          daemonProtocolVersion: null,
          inProcessSessions: 2,
          liveRelays: 0,
          answered: true
        }
      })
    ),
    'recover-1': record(
      managedStatus('recover-1', {
        recovery: {
          operation: 'activate',
          phase: 'prepared',
          version: '1.4.214+new',
          startedAt: '2026-12-01T01:00:00.000Z'
        }
      })
    ),
    'newer-1': record(
      managedStatus('newer-1', {
        activeAppVersion: '1.4.214-custom.0.5.0',
        availableUpdate: null,
        deferredUpdate: {
          outcome: 'deferred',
          candidateVersion: '1.4.214+new',
          code: ORCAD_HOST_NEWER_DEFERRAL_CODE,
          reason: 'Host newer',
          deferredAt: '2026-12-01T01:00:00.000Z'
        }
      })
    ),
    'offline-1': record(null, 'ssh: connect to host 10.0.0.42 port 22: Connection timed out')
  }
})

export const updating = dialogFixture({
  environments: fleet,
  records: runningTerminalsRecords,
  batch: {
    running: true,
    targetIds: ['gpu-1', 'gpu-2', 'build-1'],
    items: {
      'gpu-1': {
        phase: 'updated',
        message: null,
        forceableConfirmation: null,
        activeVersion: '1.4.214+new'
      },
      'gpu-2': {
        phase: 'updating',
        message: null,
        forceableConfirmation: null,
        activeVersion: null
      },
      'build-1': {
        phase: 'queued',
        message: null,
        forceableConfirmation: null,
        activeVersion: null
      }
    }
  }
})

export const completedWithIssues = dialogFixture({
  environments: fleet,
  records: {
    ...runningTerminalsRecords,
    'gpu-1': record(
      managedStatus('gpu-1', {
        activeVersion: '1.4.214+new',
        activeAppVersion: '1.4.214-custom.0.4.2',
        availableUpdate: null
      })
    )
  },
  batch: {
    running: false,
    targetIds: ['gpu-1', 'gpu-2', 'build-1'],
    items: {
      'gpu-1': {
        phase: 'updated',
        message: null,
        forceableConfirmation: null,
        activeVersion: '1.4.214+new'
      },
      'gpu-2': {
        phase: 'deferred',
        message:
          'Orca couldn’t count the terminals on this host. The update goes ahead only if no terminal daemon is running there, and any terminals Orca’s server runs itself will end.',
        forceableConfirmation: { incumbentVersion: '1.4.214+old', uncounted: true },
        activeVersion: null
      },
      'build-1': {
        phase: 'failed',
        message: 'SSH connection closed while uploading the server bundle.',
        forceableConfirmation: null,
        activeVersion: null
      }
    }
  }
})

export const allUpToDate = dialogFixture({
  environments: fleet.slice(0, 2),
  records: {
    'gpu-1': record(
      managedStatus('gpu-1', {
        activeVersion: '1.4.214+new',
        activeAppVersion: '1.4.214-custom.0.4.2',
        availableUpdate: null
      })
    ),
    'gpu-2': record(
      managedStatus('gpu-2', {
        activeVersion: '1.4.214+new',
        activeAppVersion: '1.4.214-custom.0.4.2',
        availableUpdate: null
      })
    )
  }
})
