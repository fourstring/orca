// Main-thread async bridge for off-main-thread Antigravity checkpoint forks.

import { randomUUID } from 'node:crypto'
import { cleanupAntigravityForkFiles } from './antigravity-checkpoint-fork-brain'
import {
  toAntigravityCheckpointForkError,
  type AntigravityCheckpointForkSuccess
} from './antigravity-checkpoint-fork-contract'
import { runAntigravityCheckpointForkViaWorker } from './antigravity-checkpoint-fork-worker-spawn'

export { cleanupAntigravityForkFiles }

export type ForkAntigravityAtCheckpointInput = {
  appDataDir: string
  sourceSessionId: string
  cutStepIdx: number
  newSessionId?: string
}

export async function forkAntigravityAtCheckpoint(
  input: ForkAntigravityAtCheckpointInput
): Promise<AntigravityCheckpointForkSuccess> {
  const newSessionId = input.newSessionId ?? randomUUID()
  const result = await runAntigravityCheckpointForkViaWorker({
    appDataDir: input.appDataDir,
    sourceSessionId: input.sourceSessionId,
    newSessionId,
    cutStepIdx: input.cutStepIdx
  })
  if (!result.ok) {
    throw toAntigravityCheckpointForkError(result)
  }
  return result
}
