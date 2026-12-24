import type { WorkerStartInput } from '../worker-start-input'

export const baseParams = (overrides: Partial<WorkerStartInput> = {}): WorkerStartInput => ({
  from: 'term_coord',
  spec: 'wp7 r1 invariant task',
  agent: 'codex',
  worktree: 'current',
  ...overrides
})
