// Records Antigravity's settled PLANNER_RESPONSE step_index on both prompted and reactive-wakeup turns.

import { resolveAntigravityBrainDir } from '../../antigravity/antigravity-brain-paths'
import { createAntigravityTurnCheckpointTracker } from '../../antigravity/antigravity-fork-step-resolver'
import type { AcpStructuredLane } from '../journal/acp-structured-lane'
import type { AcpStructuredLaunch } from '../launch/acp-structured-launch-resolution'
import type { AcpStructuredTurnsDeps } from '../turns/acp-turn-dispatch-contract'

export type AntigravityTurnCheckpointRecorder = {
  ready: Promise<void>
  onTurnSettled: NonNullable<AcpStructuredTurnsDeps['onTurnSettled']>
  onAgentTurnEnded: (turn?: string, cancelled?: boolean) => void
}

export function createAntigravityTurnCheckpointRecorder(input: {
  launch: Pick<AcpStructuredLaunch, 'spec' | 'args' | 'env'>
  providerSessionId: string
  getLane: () => Pick<AcpStructuredLane, 'apply'> | null
  isDisposed: () => boolean
}): AntigravityTurnCheckpointRecorder | null {
  if (input.launch.spec.agent !== 'antigravity') {
    return null
  }
  const brainDir = resolveAntigravityBrainDir(input.launch)
  const tracker = createAntigravityTurnCheckpointTracker(brainDir, input.providerSessionId)
  if (!tracker) {
    return null
  }
  const seeded = tracker.seed().catch(() => undefined)
  let tailChain: Promise<void> = seeded

  const recordTurnCheckpoint = (turn?: string): void => {
    if (input.isDisposed()) {
      return
    }
    tailChain = tailChain
      .then(async () => {
        if (input.isDisposed()) {
          return
        }
        const lane = input.getLane()
        if (!lane) {
          return
        }
        const stepIndex = await tracker.readSettledStepIndex()
        if (stepIndex !== null && !input.isDisposed()) {
          lane.apply([
            {
              type: 'turn.checkpoint',
              checkpoint: { stepIndex },
              join: { thread: input.providerSessionId, ...(turn ? { turn } : {}) }
            }
          ])
        }
      })
      .catch(() => undefined)
  }

  return {
    ready: seeded,
    onTurnSettled: ({ turn, stopReason, cancelled }) => {
      if (!cancelled && stopReason === 'end_turn') {
        recordTurnCheckpoint(turn)
      }
    },
    onAgentTurnEnded: (turn, cancelled) => {
      if (!cancelled && turn) {
        recordTurnCheckpoint(turn)
      }
    }
  }
}
