import { expect, it } from 'vitest'
import { agentSessionOperationKey } from '../../../shared/agent-session/lifecycle/operations/agent-session-operation-ledger'
import { pruneJournalWriterOperations } from '../../native-chat/agent-session-journal/journal-writer-operation-expiry'
import { openRawJournalDomainStore } from '../../runtime/agent-session/records/agent-session-record-store-test-harness'

it('Stage 2 R6 P1-4: preserves leading UTF-8 BOM in operation keys across reload, paginates 128 BOM expiry rows without looping, and never deletes unexpired plain siblings', async () => {
  const opNow = 1_800_000_000_000
  const opId = `${opNow}-${'a'.repeat(32)}`
  const makeRowJson = (callerKey: string, id: string, expiresAt: number) =>
    JSON.stringify({
      callerKey,
      operationId: id,
      fingerprint: 'fp',
      operationTimestamp: opNow,
      recordedAt: opNow,
      expiresAt,
      outcome: { status: 'pending' }
    })
  for (const callerKey of ['client-茶', '\uFEFFclient-茶']) {
    const env = openRawJournalDomainStore([], 'orca-r6-p1-4-admit-')
    try {
      const first = await env.store.admitGlobalOperation({
        callerKey,
        operationId: opId,
        fingerprint: 'identity',
        now: opNow
      })
      expect(first.decision).toBe('admit')
      if (callerKey.startsWith('\uFEFF')) {
        const hex = String(
          env.db
            .prepare('SELECT hex(CAST(operation_key AS BLOB)) AS h FROM agent_session_operations')
            .get()?.h ?? ''
        )
        expect(hex.startsWith('EFBBBF636C')).toBe(true)
      }
      const second = await env.openStore().admitGlobalOperation({
        callerKey: 'client-B',
        operationId: opId,
        fingerprint: 'identity',
        now: opNow
      })
      const count = Number(
        env.db.prepare('SELECT COUNT(*) AS c FROM agent_session_operations').get()?.c ?? 0
      )
      expect([second.decision, count]).toEqual(['replay', 1])
    } finally {
      env.close()
    }
  }

  const pageEnv = openRawJournalDomainStore([], 'orca-r6-p1-4-page-')
  try {
    const ins = pageEnv.db.prepare(
      'INSERT INTO agent_session_operations (operation_key, row_json) VALUES (?, ?)'
    )
    const expiredAt = 1_799_999_999_999
    for (let i = 0; i < 129; i += 1) {
      const callerKey = `\uFEFFbom-${String(i).padStart(3, '0')}`
      const id = `${opNow}-${String(i).padStart(32, '0')}`
      ins.run(agentSessionOperationKey(callerKey, id), makeRowJson(callerKey, id, expiredAt))
    }
    expect(pruneJournalWriterOperations(pageEnv.db, opNow)).toHaveLength(128)
    expect(pruneJournalWriterOperations(pageEnv.db, opNow)).toHaveLength(1)
    expect(
      Number(pageEnv.db.prepare('SELECT COUNT(*) AS c FROM agent_session_operations').get()?.c ?? 0)
    ).toBe(0)

    for (let i = 0; i < 128; i += 1) {
      const id = `${opNow}-${String(i + 1000).padStart(32, '0')}`
      ins.run(
        agentSessionOperationKey(`\uFEFFbad-${String(i).padStart(3, '0')}`, id),
        makeRowJson(`bad-${String(i).padStart(3, '0')}`, id, expiredAt)
      )
    }
    const tailKey = agentSessionOperationKey('valid-tail', opId)
    ins.run(tailKey, makeRowJson('valid-tail', opId, expiredAt))
    expect(pruneJournalWriterOperations(pageEnv.db, opNow)).toEqual([tailKey])
    expect(
      Number(pageEnv.db.prepare('SELECT COUNT(*) AS c FROM agent_session_operations').get()?.c ?? 0)
    ).toBe(128)
  } finally {
    pageEnv.close()
  }

  const sibEnv = openRawJournalDomainStore([], 'orca-r6-p1-4-sibling-')
  try {
    const ins = sibEnv.db.prepare(
      'INSERT INTO agent_session_operations (operation_key, row_json) VALUES (?, ?)'
    )
    ins.run(
      agentSessionOperationKey('\uFEFFclient-plain', opId),
      makeRowJson('client-plain', opId, 1_799_999_999_999)
    )
    ins.run(
      agentSessionOperationKey('client-plain', opId),
      makeRowJson('client-plain', opId, 1_800_086_700_000)
    )
    expect(pruneJournalWriterOperations(sibEnv.db, opNow)).toEqual([])
    const rows = sibEnv.db
      .prepare(
        'SELECT hex(CAST(operation_key AS BLOB)) AS h, expires_at FROM agent_session_operations ORDER BY expires_at'
      )
      .all()
    expect(rows).toHaveLength(2)
    expect([rows[0]?.expires_at, String(rows[0]?.h).startsWith('EFBBBF')]).toEqual([
      1_799_999_999_999,
      true
    ])
    expect([rows[1]?.expires_at, String(rows[1]?.h).startsWith('EFBBBF')]).toEqual([
      1_800_086_700_000,
      false
    ])
  } finally {
    sibEnv.close()
  }
})

it('Stage 1 R13 P2-1: out-of-safe-integer expiresAt rows do not crash pruneJournalWriterOperations or block global operation admissions', async () => {
  const now = 1_800_000_000_000
  const badOp = `${now}-${'b'.repeat(32)}`
  const goodOp = `${now}-${'c'.repeat(32)}`
  const env = openRawJournalDomainStore([], 'orca-r13-p2-1-unsafe-int-')
  try {
    env.db
      .prepare('INSERT INTO agent_session_operations (operation_key, row_json) VALUES (?, ?)')
      .run(
        agentSessionOperationKey('bad', badOp),
        `{"callerKey":"bad","operationId":"${badOp}","fingerprint":"fp","operationTimestamp":${now},"recordedAt":${now},"expiresAt":-9007199254740995,"outcome":{"status":"pending"}}`
      )
    expect(pruneJournalWriterOperations(env.db, now)).toEqual([])
    const count = () =>
      Number(env.db.prepare('SELECT COUNT(*) AS c FROM agent_session_operations').get()?.c ?? 0)
    expect(count()).toBe(1)
    const decision = await env.openStore().admitGlobalOperation({
      callerKey: 'good',
      operationId: goodOp,
      fingerprint: 'fp',
      now
    })
    expect([decision.decision, count()]).toEqual(['admit', 2])
  } finally {
    env.close()
  }
})
