import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { agentJournalItemKey } from '../../../../shared/agent-session/journal/agent-session-journal-item-key'
import { prepareAntigravityImport } from './journal-antigravity-import'
import {
  LEGACY_IMPORT_BLOCK_LIMITS,
  MAX_LEGACY_IMPORT_RETAINED_BYTES
} from './journal-transcript-import-limits'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function writeTranscript(
  sessionId: string,
  lines: Record<string, unknown>[]
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'orca-agy-import-'))
  dirs.push(root)
  const logs = join(root, 'brain', sessionId, '.system_generated', 'logs')
  await mkdir(logs, { recursive: true })
  const filePath = join(logs, 'transcript.jsonl')
  await writeFile(filePath, `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8')
  return filePath
}

describe('prepareAntigravityImport fork tip evidence', () => {
  it('marks only a settled final PLANNER_RESPONSE turn as forkable and rejects unsettled tips', async () => {
    const sessionId = 'conv-settled-1'
    const settledPath = await writeTranscript(sessionId, [
      {
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>first</USER_REQUEST>'
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'first answer'
      },
      {
        step_index: 3,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>second</USER_REQUEST>'
      },
      {
        step_index: 4,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'checking tools',
        tool_calls: [{ name: 'read_file' }]
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        content: 'tool result'
      },
      {
        step_index: 6,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'final answer'
      }
    ])

    const settled = await prepareAntigravityImport(
      sessionId,
      { filePath: settledPath },
      LEGACY_IMPORT_BLOCK_LIMITS,
      MAX_LEGACY_IMPORT_RETAINED_BYTES
    )
    expect(settled.ok).toBe(true)
    if (!settled.ok) {
      return
    }
    const key = (step: number) =>
      agentJournalItemKey({
        provider: 'legacy',
        agent: 'antigravity',
        sessionId,
        recordId: `step:${step}`
      })
    expect(settled.forkTipItemIds).toContain(key(6))
    expect(settled.forkTipItemIds).not.toContain(key(2))

    const runningId = 'conv-running-1'
    const runningPath = await writeTranscript(runningId, [
      {
        step_index: 1,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>still running</USER_REQUEST>'
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'calling tool',
        tool_calls: [{ name: 'run_command' }]
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        content: 'pending'
      }
    ])
    const unsettled = await prepareAntigravityImport(
      runningId,
      { filePath: runningPath },
      LEGACY_IMPORT_BLOCK_LIMITS,
      MAX_LEGACY_IMPORT_RETAINED_BYTES
    )
    expect(unsettled.ok).toBe(true)
    if (unsettled.ok) {
      expect(unsettled.forkTipItemIds).toEqual([])
    }
  })
})
