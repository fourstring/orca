import { afterEach, describe, expect, it } from 'vitest'
import {
  SELF_LOCAL_AUTHORITY,
  type HostAuthority
} from '../../../shared/execution-host/host-authority'
import type { DiffComment } from '../../../shared/file-review/diff-comment-types'
import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import {
  broadcastDiffCommentsSynced,
  serializeDiffCommentOwner
} from '@/store/slices/diff-comments/diff-comment-cross-window-broadcast'
import type { DiffCommentOwner } from '@/store/slices/diff-comments/diff-comment-owner'
import {
  mapAdmissionRefusalToNotesSendResult,
  parseDeliverReviewNotesRequest,
  parseLaunchReviewNotesAgentRequest
} from './deliver-cross-window-review-notes'
import {
  parseDiffCommentsSyncedPayload,
  startCrossWindowDiffCommentsSync
} from './diff-comments-cross-window-sync'
import { createLoopbackClusterWithFactory } from './window-bus-loopback'
import { createWindowBusClient } from './window-bus-client'

const SAMPLE_NOTE: DiffComment = {
  id: 'note-1',
  worktreeId: 'repo::/wt',
  filePath: 'src/index.ts',
  source: 'diff',
  startLine: 10,
  lineNumber: 12,
  body: 'Guard null response here',
  createdAt: 1_700_000_000_000,
  side: 'modified'
}

describe('cross-window review-notes RPC parsers and refusal mapping', () => {
  it('validates deliverToTarget requests and rejects invalid modes or empty keys', () => {
    expect(
      parseDeliverReviewNotesRequest({
        targetKey: 'win_primary:tab-1:leaf-1',
        prompt: 'src/index.ts:10-12\nGuard null response here',
        mode: 'send',
        launchSource: 'notes_send'
      })
    ).toEqual({
      targetKey: 'win_primary:tab-1:leaf-1',
      prompt: 'src/index.ts:10-12\nGuard null response here',
      mode: 'send',
      launchSource: 'notes_send'
    })

    expect(
      parseDeliverReviewNotesRequest({
        targetKey: '  ',
        prompt: 'hello',
        mode: 'send'
      })
    ).toBeNull()
    expect(
      parseDeliverReviewNotesRequest({
        targetKey: 'win_primary:tab-1:leaf-1',
        prompt: 'hello',
        mode: 'draft'
      })
    ).toBeNull()
  })

  it('validates launchNewAgent requests across local, SSH, and runtime hosts and rejects unknown agents', () => {
    expect(
      parseLaunchReviewNotesAgentRequest({
        agent: 'claude',
        worktreeId: folderWorkspaceKey('folder-1'),
        requestedSurface: 'chat',
        selectedExecutionHostId: 'runtime:env-1',
        prompt: 'Batch notes',
        promptDelivery: 'submit-after-ready',
        launchSource: 'notes_send',
        promptKeptByCaller: true
      })
    ).toEqual({
      agent: 'claude',
      worktreeId: 'folder:folder-1',
      requestedSurface: 'chat',
      selectedExecutionHostId: 'runtime:env-1',
      prompt: 'Batch notes',
      promptDelivery: 'submit-after-ready',
      launchSource: 'notes_send',
      promptKeptByCaller: true
    })

    expect(
      parseLaunchReviewNotesAgentRequest({
        agent: 'not-a-real-agent',
        worktreeId: 'repo::/wt'
      })
    ).toBeNull()

    expect(
      parseLaunchReviewNotesAgentRequest({
        agent: 'claude',
        worktreeId: 'repo::/wt',
        selectedExecutionHostId: 'bogus-host'
      })
    ).toBeNull()
  })

  it('maps admission refusals to distinct non-sent notes delivery statuses', () => {
    expect(
      mapAdmissionRefusalToNotesSendResult('AGENT_TARGET_NOT_FOUND', 'Terminal is gone', false)
    ).toEqual({
      status: 'no-active-terminal',
      code: 'terminal_gone',
      structured: false
    })
    expect(
      mapAdmissionRefusalToNotesSendResult('AGENT_INPUT_BLOCKED', 'Agent needs permission', false)
    ).toEqual({
      status: 'permission',
      code: 'terminal-send-permission',
      structured: false
    })
    expect(
      mapAdmissionRefusalToNotesSendResult(
        'AGENT_INPUT_BLOCKED',
        'Agent may be waiting for approval',
        false
      )
    ).toEqual({
      status: 'approval-unseen',
      code: 'terminal-send-approval-unseen',
      structured: false
    })
    expect(
      mapAdmissionRefusalToNotesSendResult(
        'AGENT_INPUT_BLOCKED',
        'Update Orca on this host to send to this agent',
        true
      )
    ).toEqual({
      status: 'host-update-required',
      code: 'host-send-approval-guard-missing',
      structured: true
    })
  })
})

describe('cross-window diffComments sync codec and broadcast', () => {
  const cleanups: (() => void)[] = []

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.()
    }
  })

  it('round-trips local, nested remote SSH, and folder comment owners while rejecting malformed payloads', () => {
    const nestedAuthority: HostAuthority = {
      endpoint: { kind: 'environment', environmentId: 'env-9' },
      at: 'ssh:box-a'
    }
    const owners: DiffCommentOwner[] = [
      { kind: 'worktree', worktreeId: 'repo::/wt', authority: SELF_LOCAL_AUTHORITY },
      { kind: 'worktree', worktreeId: 'repo::/wt', authority: nestedAuthority },
      {
        kind: 'folder',
        worktreeId: folderWorkspaceKey('fw-1'),
        executionHostId: 'runtime:env-9',
        runtimeEnvironmentId: 'env-9'
      }
    ]

    for (const owner of owners) {
      const parsed = parseDiffCommentsSyncedPayload({
        owner: serializeDiffCommentOwner(owner),
        comments: [SAMPLE_NOTE]
      })
      expect(parsed).toEqual({
        owner,
        comments: [
          {
            ...SAMPLE_NOTE,
            selectedText: undefined,
            sentAt: undefined
          }
        ]
      })
    }

    expect(
      parseDiffCommentsSyncedPayload({
        owner: { kind: 'worktree', worktreeId: 'repo::/wt', authorityKey: 'invalid-authority' },
        comments: [SAMPLE_NOTE]
      })
    ).toBeNull()

    expect(
      parseDiffCommentsSyncedPayload({
        owner: serializeDiffCommentOwner(owners[0]),
        comments: [{ ...SAMPLE_NOTE, side: 'original' }]
      })
    ).toBeNull()
  })

  it('broadcasts synced comments to sibling workbench windows without echoing to sender', async () => {
    const cluster = createLoopbackClusterWithFactory(createWindowBusClient)
    cleanups.push(() => cluster.dispose())

    const primaryClient = cluster.addPeer({
      windowId: 'win_primary',
      slotKey: 'primary',
      role: 'primary'
    })
    const auxClient = cluster.addPeer({
      windowId: 'win_aux_1',
      slotKey: 'right-sidebar',
      role: 'auxiliary-workbench'
    })
    const receivedByPrimary: unknown[] = []
    const receivedByAux: unknown[] = []
    const primaryReceived = new Promise<unknown>((resolve) => {
      cleanups.push(
        primaryClient.subscribeWindowEvent('diffComments.synced', (payload) => {
          receivedByPrimary.push(payload)
          resolve(payload)
        })
      )
    })
    cleanups.push(
      auxClient.subscribeWindowEvent('diffComments.synced', (payload) =>
        receivedByAux.push(payload)
      )
    )
    cleanups.push(startCrossWindowDiffCommentsSync(primaryClient))

    const owner: DiffCommentOwner = {
      kind: 'worktree',
      worktreeId: 'repo::/wt',
      authority: SELF_LOCAL_AUTHORITY
    }
    broadcastDiffCommentsSynced(owner, [SAMPLE_NOTE], auxClient)
    await primaryReceived

    expect(receivedByAux).toHaveLength(0)
    expect(receivedByPrimary).toHaveLength(1)
    expect(parseDiffCommentsSyncedPayload(receivedByPrimary[0])?.comments.map((c) => c.id)).toEqual(
      ['note-1']
    )
  })
})
