// Records Antigravity's settled PLANNER_RESPONSE step_index on each finished live ACP turn.

import { resolveAntigravityBrainDir } from '../../antigravity/antigravity-brain-paths'
import { createAntigravityTurnCheckpointTracker } from '../../antigravity/antigravity-fork-step-resolver'
import type { AcpStructuredLane } from '../journal/acp-structured-lane'
import type { AcpStructuredLaunch } from '../launch/acp-structured-launch-resolution'
import type { AcpStructuredTurnsDeps } from '../turns/acp-turn-dispatch-contract'

export function createAntigravityTurnSettledRecorder(input: {
  launch: Pick<AcpStructuredLaunch, 'spec' | 'args' | 'env'>
  providerSessionId: string
  lane: AcpStructuredLane
  isDisposed: () => boolean
}): AcpStructuredTurnsDeps['onTurnSettled'] {
  if (input.launch.spec.agent !== 'antigravity') {
    return undefined
  }
  const brainDir = resolveAntigravityBrainDir(input.launch)
  const tracker = createAntigravityTurnCheckpointTracker(brainDir, input.providerSessionId)
  if (!tracker) {
    return undefined
  }
  const seeded = tracker.seed().catch(() => undefined)
  let tailChain: Promise<void> = seeded

  return ({ turn, stopReason, cancelled }) => {
    if (cancelled || stopReason !== 'end_turn' || input.isDisposed()) {
      return
    }
    tailChain = tailChain
      .then(async () => {
        if (input.isDisposed()) {
          return
        }
        const stepIndex = await tracker.readSettledStepIndex()
        if (stepIndex !== null && !input.isDisposed()) {
          input.lane.apply([
            {
              type: 'turn.checkpoint',
              checkpoint: { stepIndex },
              join: { thread: input.providerSessionId, turn }
            }
          ])
        }
      })
      .catch(() => undefined)
  }
}
