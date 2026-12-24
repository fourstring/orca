import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { formatLspDocumentStamp } from '../../../../shared/lsp/lsp-document-stamp'
import { LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY } from '../../../../shared/lsp/lsp-runtime-capabilities'
import type { LspSyncDocumentResult } from '../../../../shared/rpc-contract/lsp/lsp-rpc-contract'
import { clearRuntimeEnvironmentConnectionGenerations } from '../../store/slices/runtime-status/runtime-status-connection-generation'
import { runtimeCompatibilityChecks } from '../rpc/compatibility/runtime-compatibility-cache'
import { replaceRuntimeEnvironmentRevisions } from '../rpc/environment-revisions/runtime-environment-revision'
import { createLspRuntimeClient, type LspRuntimeClient } from './lsp-runtime-client'
import {
  makeDoc,
  makePySession,
  makeReceipt,
  makeSyncEnvelope,
  makeTsSession,
  okEnvelope,
  REMOTE_ROUTE,
  stubContinuityBridge
} from './lsp-runtime-client-continuity.test-fixture'

type ResolverSlot = { current: (() => void) | null }

const createResolverSlot = (): ResolverSlot => ({ current: null })

function resolveCaptured(slot: ResolverSlot, label: string): void {
  const fn = slot.current
  if (!fn) {
    throw new Error(`Expected resolver for ${label}`)
  }
  slot.current = null
  fn()
}

function syncDoc(
  client: LspRuntimeClient,
  params: Parameters<LspRuntimeClient['syncDocument']>[1],
  leaseGeneration: number
) {
  return client.syncDocument(REMOTE_ROUTE, params, { leaseGeneration })
}

function awaitReady(
  client: LspRuntimeClient,
  doc: ReturnType<typeof makeDoc>,
  leaseGeneration: number,
  expectedVersion: number
) {
  return client.awaitDocumentReady({
    route: REMOTE_ROUTE,
    ...doc,
    expectedLeaseGeneration: leaseGeneration,
    expectedVersion,
    method: 'textDocument/hover'
  })
}

describe('LspRuntimeClient WP8b r7 post-recovery tail catch-up and legacy same-text save pairing', () => {
  let activeClient: LspRuntimeClient | null = null

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_700_000_000_000 })
    runtimeCompatibilityChecks.clear()
    clearRuntimeEnvironmentConnectionGenerations()
    replaceRuntimeEnvironmentRevisions([{ id: 'env-1', createdAt: 1, pairingRevision: 10 }])
  })

  afterEach(() => {
    activeClient?.dispose()
    activeClient = null
    vi.useRealTimers()
    vi.unstubAllGlobals()
    runtimeCompatibilityChecks.clear()
    clearRuntimeEnvironmentConnectionGenerations()
    replaceRuntimeEnvironmentRevisions([])
  })

  it('coalesces 3 suppressed range edits during same-host event resubscribe into one post-recovery catch-up without resending siblings or closed docs', async () => {
    const tsSession = makeTsSession(1, 'ready')
    const docDirty = makeDoc('dirty-r7.ts')
    const docSibling = makeDoc('sibling-r7.ts')
    const wireCalls: { uri: string; kind: string; version: number; text?: string }[] = []
    let holdDirtyReplayChanges = false
    const heldReplayChange = createResolverSlot()

    const bridge = stubContinuityBridge({
      onCall: async ({ method, params }) => {
        if (method === 'lsp.statusList') {
          return okEnvelope({ sessions: [tsSession] })
        }
        if (method === 'lsp.syncDocument') {
          const uri = String(params?.documentUri ?? '')
          const kind = String(params?.syncKind ?? '')
          const ver = Number(params?.expectedVersion ?? params?.version ?? 1)
          if (kind !== 'await') {
            const changes = Array.isArray(params?.contentChanges)
              ? params.contentChanges
              : undefined
            const first =
              changes &&
              changes.length > 0 &&
              typeof changes[0] === 'object' &&
              changes[0] !== null &&
              'text' in changes[0] &&
              typeof changes[0].text === 'string'
                ? changes[0].text
                : undefined
            wireCalls.push({
              uri,
              kind,
              version: ver,
              text: typeof params?.text === 'string' ? params.text : first
            })
          }
          if (holdDirtyReplayChanges && uri === docDirty.documentUri && kind === 'change') {
            await new Promise<void>((resolve) => {
              heldReplayChange.current = resolve
            })
          }
          return makeSyncEnvelope(
            [makeReceipt(tsSession, true, ver, formatLspDocumentStamp('r7', 1, ver))],
            'rt-1',
            kind === 'await' ? 'settled' : undefined
          )
        }
        return okEnvelope({})
      }
    })

    const client = createLspRuntimeClient({ initialReconnectDelayMs: 10, maxReconnectDelayMs: 40 })
    activeClient = client
    await client.ensureEventStream(REMOTE_ROUTE)
    const genDirty = client.mintDocumentLeaseGeneration()
    const genSibling = client.mintDocumentLeaseGeneration()

    await syncDoc(client, { ...docDirty, syncKind: 'open', version: 1, text: 'ab' }, genDirty)
    await syncDoc(
      client,
      { ...docDirty, syncKind: 'save', version: 1, savedVersion: 1, text: 'ab' },
      genDirty
    )
    await syncDoc(
      client,
      { ...docDirty, syncKind: 'change', version: 2, contentChanges: [{ text: 'ab1' }] },
      genDirty
    )
    await syncDoc(client, { ...docSibling, syncKind: 'open', version: 1, text: 'sib' }, genSibling)

    wireCalls.length = 0
    holdDirtyReplayChanges = true
    const firstStream = bridge.streamCallbacks[0]
    if (!firstStream) {
      throw new Error('Expected initial event stream subscription')
    }
    firstStream.onClose?.()

    const appendRangeChar = (version: number, col: number, ch: string) =>
      syncDoc(
        client,
        {
          ...docDirty,
          syncKind: 'change',
          version,
          contentChanges: [
            {
              range: { start: { line: 0, character: col }, end: { line: 0, character: col } },
              text: ch
            }
          ]
        },
        genDirty
      )

    for (const step of [
      { nextVer: 3, col: 3, ch: '2' },
      { nextVer: 4, col: 4, ch: '3' },
      { nextVer: 5, col: 5, ch: '4' }
    ]) {
      await vi.waitFor(() => expect(heldReplayChange.current).not.toBeNull())
      expect(await appendRangeChar(step.nextVer, step.col, step.ch)).toEqual({ syncedSessions: [] })
      if (step.nextVer === 5) {
        holdDirtyReplayChanges = false
      }
      resolveCaptured(heldReplayChange, `replay change before v${String(step.nextVer)}`)
    }

    await expect(awaitReady(client, docDirty, genDirty, 5)).resolves.toMatchObject({
      status: 'ready',
      version: 5,
      leaseGeneration: genDirty
    })
    await expect(awaitReady(client, docSibling, genSibling, 1)).resolves.toMatchObject({
      status: 'ready',
      version: 1,
      leaseGeneration: genSibling
    })
    expect(wireCalls.filter((c) => c.uri === docSibling.documentUri)).toEqual([
      { uri: docSibling.documentUri, kind: 'open', version: 1, text: 'sib' }
    ])
    expect(wireCalls.filter((c) => c.uri === docDirty.documentUri && c.version === 5)).toEqual([
      { uri: docDirty.documentUri, kind: 'change', version: 5, text: 'ab1234' }
    ])

    wireCalls.length = 0
    holdDirtyReplayChanges = true
    const secondStream = bridge.streamCallbacks[1]
    if (!secondStream) {
      throw new Error('Expected second event stream subscription')
    }
    secondStream.onClose?.()
    for (const step of [
      { nextVer: 6, col: 6, ch: '5' },
      { nextVer: 7, col: 7, ch: '6' },
      { nextVer: 8, col: 8, ch: '7' }
    ]) {
      await vi.waitFor(() => expect(heldReplayChange.current).not.toBeNull())
      await appendRangeChar(step.nextVer, step.col, step.ch)
      if (step.nextVer === 8) {
        await syncDoc(client, { ...docDirty, syncKind: 'close', version: 8 }, genDirty)
        holdDirtyReplayChanges = false
      }
      resolveCaptured(heldReplayChange, `replay change before close v${String(step.nextVer)}`)
    }
    await vi.waitFor(() =>
      expect(
        client.getDocumentSyncSnapshot(REMOTE_ROUTE, docSibling.documentUri)?.hostRecovering
      ).toBe(false)
    )
    const closeIdx = wireCalls.findIndex(
      (c) => c.uri === docDirty.documentUri && c.kind === 'close'
    )
    expect(closeIdx).toBeGreaterThanOrEqual(0)
    expect(wireCalls.slice(closeIdx + 1).filter((c) => c.uri === docDirty.documentUri)).toEqual([])
  })

  it('settles persistent-legacy open@low + same-text save@high by session intersection across both reply orders and compensates once on insufficient save evidence', async () => {
    const pyPrimary = makePySession('basedpyright', 'ready', 1, 0)
    const pyLint = makePySession('ruff', 'ready', 1, 0)
    const doc1 = makeDoc('legacy-save.py', 'python')
    const doc2 = makeDoc('legacy-peer.py', 'python')
    const wireCalls: { uri: string; kind: string; version?: number; text?: string }[] = []
    let holdDoc1Open = false
    let holdDoc1Save = false
    let holdDoc2Open = false
    let saveSessionsReply: string[] = [pyPrimary.sessionKey, pyLint.sessionKey]
    const doc1OpenGate = createResolverSlot()
    const doc1SaveGate = createResolverSlot()
    const doc2OpenGate = createResolverSlot()

    const bridge = stubContinuityBridge({
      omitCapabilities: [LSP_PER_SERVER_DOCUMENT_SYNC_RUNTIME_CAPABILITY],
      onCall: async ({ method, params }) => {
        if (method === 'lsp.statusList') {
          return okEnvelope({ sessions: [pyPrimary, pyLint] })
        }
        if (method === 'lsp.syncDocument') {
          const uri = String(params?.documentUri ?? '')
          const kind = String(params?.syncKind ?? '')
          wireCalls.push({
            uri,
            kind,
            version: typeof params?.version === 'number' ? params?.version : undefined,
            text: typeof params?.text === 'string' ? params?.text : undefined
          })
          if (uri === doc1.documentUri && kind === 'open' && holdDoc1Open) {
            holdDoc1Open = false
            await new Promise<void>((resolve) => {
              doc1OpenGate.current = resolve
            })
          }
          if (uri === doc1.documentUri && kind === 'save' && holdDoc1Save) {
            holdDoc1Save = false
            await new Promise<void>((resolve) => {
              doc1SaveGate.current = resolve
            })
            return okEnvelope<LspSyncDocumentResult>({ syncedSessions: [...saveSessionsReply] })
          }
          if (uri === doc2.documentUri && kind === 'open' && holdDoc2Open) {
            holdDoc2Open = false
            await new Promise<void>((resolve) => {
              doc2OpenGate.current = resolve
            })
          }
          return okEnvelope<LspSyncDocumentResult>({
            syncedSessions: [pyPrimary.sessionKey, pyLint.sessionKey]
          })
        }
        return okEnvelope({})
      }
    })

    const client = createLspRuntimeClient()
    activeClient = client
    await client.ensureEventStream(REMOTE_ROUTE)
    await client.statusList(REMOTE_ROUTE)
    const gen1 = client.mintDocumentLeaseGeneration()
    const gen2 = client.mintDocumentLeaseGeneration()

    await syncDoc(client, { ...doc1, syncKind: 'open', version: 1, text: 'x = 1' }, gen1)
    await syncDoc(
      client,
      { ...doc1, syncKind: 'change', version: 2, contentChanges: [{ text: 'x = 2' }] },
      gen1
    )
    await syncDoc(client, { ...doc2, syncKind: 'open', version: 1, text: 'y = 1' }, gen2)

    wireCalls.length = 0
    holdDoc1Open = true
    holdDoc1Save = true
    holdDoc2Open = true
    saveSessionsReply = [pyPrimary.sessionKey, pyLint.sessionKey]
    bridge.emitControlState(10, 'reconnecting', null)
    bridge.emitControlState(11, 'ready', Date.now() + 50)
    await vi.waitFor(() => expect(doc1OpenGate.current).not.toBeNull())
    const saveV2 = syncDoc(
      client,
      { ...doc1, syncKind: 'save', version: 2, savedVersion: 2, text: 'x = 2' },
      gen1
    )
    await vi.waitFor(() => expect(doc1SaveGate.current).not.toBeNull())
    resolveCaptured(doc1OpenGate, 'doc1 open@1')
    await vi.waitFor(() => expect(doc2OpenGate.current).not.toBeNull())
    expect(
      client.getTrackedOpenDocuments(REMOTE_ROUTE).find((d) => d.documentUri === doc1.documentUri)
        ?.needsLeaseRebuild
    ).toBe(true)
    resolveCaptured(doc1SaveGate, 'doc1 save@2 while doc2 recovering')
    await saveV2
    resolveCaptured(doc2OpenGate, 'doc2 open@1')
    await expect(awaitReady(client, doc1, gen1, 2)).resolves.toMatchObject({
      status: 'ready',
      version: 2,
      leaseGeneration: gen1
    })
    expect(wireCalls.filter((c) => c.uri === doc1.documentUri)).toEqual([
      { uri: doc1.documentUri, kind: 'open', version: 1, text: 'x = 2' },
      { uri: doc1.documentUri, kind: 'save', version: 2, text: 'x = 2' }
    ])

    await syncDoc(
      client,
      { ...doc1, syncKind: 'change', version: 3, contentChanges: [{ text: 'x = 3' }] },
      gen1
    )
    wireCalls.length = 0
    holdDoc1Open = true
    holdDoc1Save = true
    bridge.emitControlState(12, 'reconnecting', null)
    bridge.emitControlState(13, 'ready', Date.now() + 100)
    await vi.waitFor(() => expect(doc1OpenGate.current).not.toBeNull())
    const saveV3 = syncDoc(
      client,
      { ...doc1, syncKind: 'save', version: 3, savedVersion: 3, text: 'x = 3' },
      gen1
    )
    await vi.waitFor(() => expect(doc1SaveGate.current).not.toBeNull())
    resolveCaptured(doc1SaveGate, 'doc1 save@3 first')
    await saveV3
    resolveCaptured(doc1OpenGate, 'doc1 open@2 second')
    await expect(awaitReady(client, doc1, gen1, 3)).resolves.toMatchObject({
      status: 'ready',
      version: 3,
      leaseGeneration: gen1
    })
    expect(wireCalls.filter((c) => c.uri === doc1.documentUri)).toEqual([
      { uri: doc1.documentUri, kind: 'open', version: 2, text: 'x = 3' },
      { uri: doc1.documentUri, kind: 'save', version: 3, text: 'x = 3' }
    ])

    await syncDoc(
      client,
      { ...doc1, syncKind: 'change', version: 4, contentChanges: [{ text: 'x = 4' }] },
      gen1
    )
    wireCalls.length = 0
    holdDoc1Open = true
    holdDoc1Save = true
    holdDoc2Open = true
    saveSessionsReply = []
    bridge.emitControlState(14, 'reconnecting', null)
    bridge.emitControlState(15, 'ready', Date.now() + 150)
    await vi.waitFor(() => expect(doc1OpenGate.current).not.toBeNull())
    const saveV4 = syncDoc(
      client,
      { ...doc1, syncKind: 'save', version: 4, savedVersion: 4, text: 'x = 4' },
      gen1
    )
    await vi.waitFor(() => expect(doc1SaveGate.current).not.toBeNull())
    resolveCaptured(doc1OpenGate, 'doc1 open@3')
    await vi.waitFor(() => expect(doc2OpenGate.current).not.toBeNull())
    resolveCaptured(doc1SaveGate, 'doc1 empty save@4')
    await saveV4
    resolveCaptured(doc2OpenGate, 'doc2 open@1 after empty save@4')
    await expect(awaitReady(client, doc1, gen1, 4)).resolves.toMatchObject({
      status: 'ready',
      version: 4,
      leaseGeneration: gen1
    })
    expect(wireCalls.filter((c) => c.uri === doc1.documentUri)).toEqual([
      { uri: doc1.documentUri, kind: 'open', version: 3, text: 'x = 4' },
      { uri: doc1.documentUri, kind: 'save', version: 4, text: 'x = 4' },
      { uri: doc1.documentUri, kind: 'open', version: 4, text: 'x = 4' }
    ])
  })
})
