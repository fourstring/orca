// Main-thread async bridge for off-main-thread Antigravity checkpoint forks.

import { randomUUID } from 'node:crypto'
import { cleanupAntigravityForkFiles } from './antigravity-checkpoint-fork-brain'
import {
  AntigravityForkBoundaryError,
  toAntigravityCheckpointForkError,
  type AntigravityCheckpointForkRequest,
  type AntigravityCheckpointForkResult,
  type AntigravityCheckpointForkSuccess
} from './antigravity-checkpoint-fork-contract'
import {
  runAntigravityCheckpointForkViaWorker,
  waitForAntigravityForkWorkerRetired
} from './antigravity-checkpoint-fork-worker-spawn'

export { cleanupAntigravityForkFiles }

export type ForkAntigravityAtCheckpointInput = {
  appDataDir: string
  sourceSessionId: string
  cutStepIdx: number
  newSessionId?: string
}

export type ForkAntigravityAtCheckpointDeps = {
  runWorker: (request: AntigravityCheckpointForkRequest) => Promise<AntigravityCheckpointForkResult>
  waitForWorkerRetired: () => Promise<void>
}

const DEFAULT_DEPS: ForkAntigravityAtCheckpointDeps = {
  runWorker: runAntigravityCheckpointForkViaWorker,
  waitForWorkerRetired: waitForAntigravityForkWorkerRetired
}

export async function forkAntigravityAtCheckpoint(
  input: ForkAntigravityAtCheckpointInput,
  deps: ForkAntigravityAtCheckpointDeps = DEFAULT_DEPS
): Promise<AntigravityCheckpointForkSuccess> {
  const newSessionId = input.newSessionId ?? randomUUID()
  if (newSessionId === input.sourceSessionId) {
    throw new AntigravityForkBoundaryError(
      'Target Antigravity session ID must differ from source session ID.'
    )
  }
  let result: AntigravityCheckpointForkResult
  try {
    result = await deps.runWorker({
      appDataDir: input.appDataDir,
      sourceSessionId: input.sourceSessionId,
      newSessionId,
      cutStepIdx: input.cutStepIdx
    })
  } catch (error) {
    await deps.waitForWorkerRetired().catch(() => undefined)
    await cleanupAntigravityForkFiles(input.appDataDir, newSessionId).catch(() => undefined)
    throw error
  }
  if (!result.ok) {
    if (result.code !== 'target_exists') {
      // Wait for a timed-out/crashed worker to finish exiting before sweeping temp and target files.
      await deps.waitForWorkerRetired().catch(() => undefined)
      await cleanupAntigravityForkFiles(input.appDataDir, newSessionId).catch(() => undefined)
    }
    throw toAntigravityCheckpointForkError(result)
  }
  return result
}
