import { expect, it, vi } from 'vitest'
import type {
  InlineChatCreateResult,
  InlineChatReanchorResult
} from '../../../../../shared/inline-chat/inline-chat-types'
import * as rpc from '@/runtime/inline-chat/inline-chat-rpc-client'
import { applyInlineChatSubscriptionEvent } from './inline-chat-subscription-event-apply'
import { buildInlineChatFileResolutionKey } from './inline-chat-store-keys'
import { resolveInlineChatCreation, settleCreatedInlineChat } from './inline-chat-created-window'
import {
  changeInlineChatComposer,
  moveInlineChatComposer,
  recoverInlineChatEdit,
  settleInlineChatComposer
} from './inline-chat-composer-lifetime'
import { appendInlineChatRecovery, changeInlineChatPaths } from './inline-chat-composer-images'
import {
  rememberInlineChatWindow,
  transitionRememberedWindows
} from './inline-chat-window-transitions'
import {
  syncWindowAfterAnchorDeletion,
  syncWindowAfterAnchorMerge,
  syncWindowAfterThreadDeletion
} from './inline-chat-window-sync'
import type {
  InlineChatFloatingDraftWindowState,
  InlineChatFloatingThreadWindowState
} from './inline-chat-store-types'

const original: InlineChatFloatingThreadWindowState = {
  mode: 'thread',
  hostId: 'local',
  worktree: 'id:project',
  worktreeId: 'project',
  fileId: 'file',
  filePath: 'entry.ts',
  surfaceKind: 'monaco-file',
  viewTarget: { kind: 'folder' },
  anchorId: 'anchor',
  threadId: 'source',
  sessionId: 'session',
  anchorRect: null,
  anchorSnapshot: null,
  resolutionKey: null,
  composerId: 'original',
  composer: { text: 'typing', paths: ['/local/image.png'], agent: 'codex', permission: 'ask' }
}

const draft: InlineChatFloatingDraftWindowState = {
  ...original,
  hostId: 'runtime:paired',
  mode: 'draft',
  draftId: 'plus',
  existingAnchorId: 'anchor',
  range: { startLine: 1, endLine: 1, startCol: 1, endCol: 2 },
  selectedRawText: 'x',
  selectedVisibleText: null,
  visibleTextOccurrence: null,
  mdBlockStartLine: null,
  mdBlockEndLine: null,
  languageId: null,
  isDiffOriginalSide: false,
  composer: {
    ...original.composer!,
    text: 'first [Image #1]',
    attempt: { clientOperationId: 'create', clientMessageId: 'message', pending: true }
  }
}

const thread: InlineChatCreateResult['thread'] = {
  threadId: 'published',
  sessionId: 'new',
  anchorId: 'anchor',
  parentThreadId: null,
  forkSourceItemId: null,
  forkKind: 'root',
  originWorkspaceId: 'project',
  originWorktreeIdentityKey: 'project',
  isForeignWorktree: false,
  agentId: 'codex',
  supportsPermissionMode: true,
  liveState: 'idle',
  title: 'first',
  messageCount: 0,
  createdAt: 1,
  updatedAt: 1
}
const anchor: InlineChatCreateResult['anchor'] = {
  anchorId: 'anchor',
  anchorKind: 'commit',
  uncommittedSource: null,
  originCommitSha: 'base',
  originCommitSubject: null,
  originCommitTimestamp: null,
  baseCommitSha: null,
  anchorFilePath: 'old.ts',
  originalRange: draft.range!,
  selectedRawText: 'x',
  selectedVisibleText: null,
  visibleTextOccurrence: null,
  mdBlockStartLine: null,
  mdBlockEndLine: null,
  isFromHistoricalCommit: false,
  isAncestorCommit: true,
  resolution: {
    kind: 'anchored',
    currentStartLine: 1,
    currentStartCol: 1,
    currentEndLine: 1,
    currentEndCol: 2
  },
  threads: [thread]
}
const published: InlineChatFloatingThreadWindowState = {
  ...original,
  threadId: thread.threadId,
  sessionId: thread.sessionId,
  anchorSnapshot: anchor
}

async function pendingReanchor(buffer: 'dirty' | 'clean') {
  const { createTestStore } = await import('../../testing/app-store-test-fixture')
  const store = createTestStore()
  const { getState, setState } = store
  const { hostId, worktree } = draft
  const target = {
    worktree,
    filePath: 'new.ts',
    viewTarget: { kind: 'working-tree' as const, headSha: null }
  }
  const options = {
    hostId,
    resolutionKey: buildInlineChatFileResolutionKey({ ...target, hostId }),
    surfaceKind: 'monaco-diff-modified' as const
  }
  getState().openInlineChatDraft({
    ...draft,
    filePath: 'old.ts',
    viewTarget: { kind: 'commit', commitSha: 'base' },
    surfaceKind: 'monaco-diff-original',
    isDiffOriginalSide: true,
    composer: original.composer
  })
  const withheld = Promise.withResolvers<InlineChatReanchorResult>()
  const move = vi.spyOn(rpc, 'reanchorInlineChat').mockReturnValueOnce(withheld.promise)
  const pending = getState().reanchorInlineChat(
    {
      ...target,
      anchorId: 'anchor',
      range: { startLine: 20, startCol: 1, endLine: 20, endCol: 2 },
      selectedRawText: 'x',
      dirtyBuffer: buffer === 'dirty' ? { kind: 'full', content: `${'\n'.repeat(19)}x` } : undefined
    },
    options
  )
  const scope = { repoCommonDirKey: 'repo', remoteKeys: [], anchorFilePath: 'new.ts' }
  const updated = (anchorId: string, mergedFromAnchorId?: string) =>
    applyInlineChatSubscriptionEvent(setState, getState, hostId, {
      ...scope,
      type: 'anchorUpdated',
      anchorId,
      mergedFromAnchorId
    })
  const deleted = (anchorId: string) =>
    applyInlineChatSubscriptionEvent(setState, getState, hostId, {
      ...scope,
      type: 'anchorDeleted',
      anchorId
    })
  return { getState, setState, updated, deleted, pending, withheld, move, options, target }
}

it('keeps the newer survivor selection when the earlier merge reply arrives last', async () => {
  const { getState, updated, deleted, pending, withheld, move, options, target } =
    await pendingReanchor('dirty')
  const survivor = {
    ...anchor,
    anchorFilePath: 'new.ts',
    anchorId: 'merged',
    threads: [{ ...thread, anchorId: 'merged' }]
  }
  try {
    updated('merged', 'anchor')
    deleted('anchor')
    const latest = Promise.withResolvers<InlineChatReanchorResult>()
    move.mockReturnValueOnce(latest.promise)
    const newer = getState().reanchorInlineChat(
      {
        ...target,
        anchorId: 'merged',
        range: { startLine: 21, startCol: 1, endLine: 21, endCol: 2 },
        selectedRawText: 'y',
        dirtyBuffer: { kind: 'full', content: `${'\n'.repeat(20)}y` }
      },
      options
    )
    updated('merged')
    latest.resolve({ anchor: { ...survivor, selectedRawText: 'y' }, mergedFromAnchorId: null })
    await newer
    withheld.resolve({ anchor: survivor, mergedFromAnchorId: 'anchor' })
    await pending
    deleted('merged')
    expect(getState().inlineChatFloatingWindow).toMatchObject({
      existingAnchorId: null,
      selectedRawText: 'y',
      range: { startLine: 21, endLine: 21 },
      dirtyBuffer: { kind: 'full', content: `${'\n'.repeat(20)}y` },
      composer: { text: 'typing', paths: ['/local/image.png'] }
    })
  } finally {
    move.mockRestore()
  }
})

it('holds the question when a same-path event and fresh resolution contradict the pending move', async () => {
  const { getState, updated, deleted, pending, withheld, move, options, target } =
    await pendingReanchor('dirty')
  const fresh = vi.spyOn(rpc, 'resolveInlineChatsForFile').mockResolvedValueOnce({
    anchored: [
      {
        ...anchor,
        anchorFilePath: 'new.ts',
        selectedRawText: 'y',
        originalRange: { startLine: 21, startCol: 1, endLine: 21, endCol: 2 }
      }
    ],
    unanchored: [],
    repoIdentity: { kind: 'git', repoCommonDirKey: 'repo', remoteKeys: [] },
    hasHiddenNonAncestorUnanchored: false,
    renameLimitExceeded: false,
    renameLookupTimedOut: false
  })
  try {
    updated('anchor')
    await getState().resolveInlineChatFile({ ...target, hostId: draft.hostId })
    withheld.resolve({ anchor: { ...anchor, anchorFilePath: 'new.ts' }, mergedFromAnchorId: null })
    await pending
    deleted('anchor')
    expect(getState().inlineChatFloatingWindow).toMatchObject({
      existingAnchorId: null,
      range: null,
      selectedRawText: '',
      composer: { text: 'typing', paths: ['/local/image.png'] }
    })
  } finally {
    getState().evictInlineChatFileResolution(options.resolutionKey)
    fresh.mockRestore()
    move.mockRestore()
  }
})

it('does not repopulate a deleted anchor after its held question gets a replacement draft ID', async () => {
  const { getState, setState, updated, deleted, pending, withheld, move, options, target } =
    await pendingReanchor('clean')
  try {
    setState({
      inlineChatFileResolutions: {
        [options.resolutionKey]: {
          key: options.resolutionKey,
          request: { ...target, hostId: draft.hostId, includeNonAncestorUnanchored: false },
          status: 'ready',
          stale: false,
          error: null,
          generation: 1,
          updatedAt: 1,
          result: {
            anchored: [anchor],
            unanchored: [],
            repoIdentity: { kind: 'git', repoCommonDirKey: 'repo', remoteKeys: [] },
            hasHiddenNonAncestorUnanchored: false,
            renameLimitExceeded: false,
            renameLookupTimedOut: false
          }
        }
      }
    })
    updated('anchor')
    deleted('anchor')
    getState().openInlineChatDraft({
      ...draft,
      ...target,
      ...options,
      draftId: 'fresh',
      existingAnchorId: null,
      selectedRawText: 'fresh',
      composer: undefined
    })
    withheld.resolve({ anchor: { ...anchor, anchorFilePath: 'new.ts' }, mergedFromAnchorId: null })
    await pending
    expect(getState().inlineChatFloatingWindow).toMatchObject({
      draftId: 'fresh',
      selectedRawText: 'fresh',
      composer: { text: 'typing', paths: ['/local/image.png'] }
    })
    expect(getState().inlineChatFileResolutions[options.resolutionKey].result?.anchored).toEqual([])
  } finally {
    getState().evictInlineChatFileResolution(options.resolutionKey)
    move.mockRestore()
  }
})

it.each(['early', 'replay'])(
  'retains both unsent inputs in one published owner after %s creation',
  (order) => {
    const session = { ...published, hostId: draft.hostId }
    const background = { ...original, hostId: draft.hostId }
    const onPublished = moveInlineChatComposer(draft, session)
    const later = {
      ...onPublished,
      composer: {
        ...original.composer!,
        text: 'later [Image #1]',
        paths: [],
        uploadedPaths: ['/host/later.png']
      }
    }
    let before = moveInlineChatComposer(later, background)
    if (order === 'replay') {
      const windows = { inlineChatFloatingWindow: before, inlineChatHiddenByFileId: {} }
      const failed = changeInlineChatComposer(windows, draft, (current) =>
        settleInlineChatComposer(
          current,
          { ...draft.composer!, attempt: { ...draft.composer!.attempt!, pending: false } },
          'create'
        )
      ).inlineChatFloatingWindow!
      const resumed = moveInlineChatComposer(failed, draft)
      const composer = {
        ...resumed.composer!,
        attempt: { ...resumed.composer!.attempt!, pending: true }
      }
      expect(composer.attempt).toEqual(draft.composer!.attempt)
      before = moveInlineChatComposer({ ...resumed, composer }, background)
    }
    const settled = transitionRememberedWindows({ file: rememberInlineChatWindow(before) }, (win) =>
      settleCreatedInlineChat(
        win,
        { thread, anchor },
        draft.hostId,
        'id:project',
        { worktree: 'id:project', agent: 'codex', anchorId: 'anchor', clientOperationId: 'create' },
        { hostId: draft.hostId, draftId: 'plus', composerId: draft.composerId }
      )
    ).file
    expect(settled).toMatchObject({ sessionId: 'session', composerId: before.composerId })
    expect(settled.parkedComposers).toHaveLength(1)
    const restored = moveInlineChatComposer({ ...settled, fileId: 'file' }, session)
    expect(restored.composerId).toBe(later.composerId)
    expect(restored.composer).toMatchObject({
      text: 'first [Image #1]\n\nlater [Image #2]',
      paths: ['/local/image.png'],
      uploadedPaths: ['/host/later.png'],
      error: expect.any(String)
    })
    expect(restored.composer?.attempt).toBeUndefined()
  }
)

it('keeps overlapping recovered image occurrences when adding only a file', () => {
  const merged = appendInlineChatRecovery(
    { text: 'first [Image #1]', paths: ['same.png'] },
    { text: 'later [Image #1] and [Image #2]', paths: ['same.png', 'later.png'] }
  )
  const added = changeInlineChatPaths(
    { ...original.composer!, ...merged },
    { add: ['info.md', 'info.md'] }
  )
  expect(added.paths).toEqual(['same.png', 'same.png', 'later.png', 'info.md'])
  expect(added.text).toBe('first [Image #1]\n\nlater [Image #2] and [Image #3]')
})

it('keeps distinct uploaded snapshots of the same path and refuses partial delivery', async () => {
  const { orderedInlineChatUploadPaths } =
    await import('@/components/inline-chat/inline-chat-attachments')
  const paths = ['same.png', 'same.png', 'later.png', 'info.md']
  const uploaded = paths.map((sourcePath, index) => ({
    sourcePath,
    path: `/U${index + 1}/${sourcePath}`
  }))
  expect(orderedInlineChatUploadPaths(paths, { uploaded, failed: [], skipped: [] })).toEqual([
    '/U1/same.png',
    '/U2/same.png',
    '/U3/later.png',
    '/U4/info.md'
  ])
  expect(
    orderedInlineChatUploadPaths(paths, {
      uploaded: uploaded.slice(1),
      failed: [{ sourcePath: 'same.png', reason: 'rejected' }],
      skipped: []
    })
  ).toBeNull()
})

it('settles a late create under the verified merged session, never the deleted anchor', () => {
  const owner = { ...original, hostId: draft.hostId, composerId: 'earlier' }
  const creating = moveInlineChatComposer(owner, draft)
  const destination = {
    ...anchor,
    anchorId: 'merged',
    threads: [
      { ...thread, anchorId: 'merged', sessionId: owner.sessionId, threadId: owner.threadId },
      { ...thread, anchorId: 'merged' }
    ]
  }
  const moved = syncWindowAfterAnchorMerge(
    creating,
    draft.hostId,
    'anchor',
    'merged',
    destination,
    {
      filePath: 'new.ts',
      viewTarget: { kind: 'working-tree', headSha: 'base' },
      resolutionKey: 'new',
      surfaceKind: 'monaco-diff-modified'
    }
  )
  const current = syncWindowAfterAnchorDeletion(moved, draft.hostId, 'anchor')!
  const options = {
    hostId: draft.hostId,
    draftId: draft.draftId,
    composerId: creating.composerId,
    resolutionKey: 'old'
  }
  const params = {
    worktree: draft.worktree,
    agent: 'codex' as const,
    anchorId: 'anchor',
    clientOperationId: 'create'
  }
  const resolved = resolveInlineChatCreation(
    {
      inlineChatFloatingWindow: current,
      inlineChatHiddenByFileId: {},
      inlineChatFileResolutions: {}
    },
    { thread, anchor },
    draft.hostId,
    draft.worktree,
    params,
    options
  )
  expect(resolved?.result?.thread.anchorId).toBe('merged')
  const settled = settleCreatedInlineChat(
    current,
    resolved!.result,
    draft.hostId,
    draft.worktree,
    params,
    options
  )
  expect(settled).toMatchObject({
    mode: 'thread',
    anchorId: 'merged',
    anchorSnapshot: destination,
    surfaceKind: 'monaco-diff-modified',
    filePath: 'new.ts',
    resolutionKey: 'new',
    composer: draft.composer
  })
})

it('restores the original rename side without resurrecting a sibling deleted while parked', () => {
  const left: InlineChatFloatingThreadWindowState = {
    ...published,
    filePath: 'old.ts',
    surfaceKind: 'monaco-diff-original',
    resolutionKey: 'old',
    viewTarget: { kind: 'commit', commitSha: 'base' },
    anchorSnapshot: {
      ...anchor,
      threads: [thread, { ...thread, threadId: 'gone', sessionId: 'gone' }]
    }
  }
  const right = moveInlineChatComposer(left, {
    ...original,
    anchorId: 'right',
    filePath: 'new.ts',
    surfaceKind: 'monaco-diff-modified',
    viewTarget: { kind: 'index', headSha: 'base' },
    resolutionKey: 'new'
  })
  const pruned = syncWindowAfterThreadDeletion(right, 'local', 'anchor', 'gone', false)
  const fallback = syncWindowAfterThreadDeletion(pruned, 'local', 'right', 'source', true)
  expect(fallback).toMatchObject({ ...left, anchorSnapshot: anchor })
  expect(syncWindowAfterAnchorDeletion(fallback, 'local', 'right')).toBe(fallback)
})

it('detaches a parked question with the entire verified selection, not the original side of a rename', () => {
  const question = {
    ...draft,
    existingAnchorId: 'old',
    filePath: 'old.ts',
    surfaceKind: 'monaco-diff-original' as const,
    viewTarget: { kind: 'commit' as const, commitSha: 'base' },
    isDiffOriginalSide: true,
    range: { startLine: 2, startCol: 1, endLine: 2, endCol: 9 },
    selectedRawText: 'old-code',
    selectedVisibleText: 'old',
    visibleTextOccurrence: 2,
    mdBlockStartLine: 2,
    mdBlockEndLine: 3,
    composer: original.composer
  }
  const parked = moveInlineChatComposer(question, { ...original, hostId: question.hostId })
  const updated = syncWindowAfterAnchorMerge(parked, question.hostId, 'old', 'new')
  const selection = {
    worktree: question.worktree,
    anchorId: 'old',
    filePath: 'new.ts',
    viewTarget: { kind: 'working-tree' as const, headSha: 'base' },
    range: { startLine: 20, startCol: 1, endLine: 20, endCol: 2 },
    selectedRawText: 'x',
    dirtyBuffer: { kind: 'full' as const, content: `${'added\n'.repeat(19)}x` }
  }
  const verified = syncWindowAfterAnchorMerge(updated, question.hostId, 'old', 'new', undefined, {
    filePath: selection.filePath,
    viewTarget: selection.viewTarget,
    surfaceKind: 'monaco-diff-modified',
    selection
  })
  const detached = syncWindowAfterThreadDeletion(verified, question.hostId, 'new', 'last', true)
  const restored = moveInlineChatComposer(detached, question)
  expect(restored).toMatchObject({
    mode: 'draft',
    existingAnchorId: null,
    filePath: 'new.ts',
    surfaceKind: 'monaco-diff-modified',
    isDiffOriginalSide: false,
    viewTarget: { kind: 'working-tree', headSha: 'base' },
    range: { startLine: 20, startCol: 1, endLine: 20, endCol: 2 },
    selectedRawText: 'x',
    selectedVisibleText: null,
    visibleTextOccurrence: null,
    mdBlockStartLine: null,
    mdBlockEndLine: null,
    dirtyBuffer: { kind: 'full', content: `${'added\n'.repeat(19)}x` },
    composer: { text: 'typing', paths: ['/local/image.png'] }
  })
})

it('keeps the question but requires a fresh selection after an unverified anchor move and deletion', () => {
  const question = { ...draft, composer: original.composer }
  const verified = syncWindowAfterAnchorMerge(
    question,
    draft.hostId,
    'anchor',
    'anchor',
    undefined,
    {
      filePath: draft.filePath,
      viewTarget: draft.viewTarget,
      selection: {
        worktree: draft.worktree,
        anchorId: 'anchor',
        filePath: draft.filePath,
        viewTarget: draft.viewTarget,
        range: draft.range!,
        selectedRawText: 'x'
      }
    }
  )
  const moved = syncWindowAfterAnchorMerge(
    verified,
    draft.hostId,
    'anchor',
    'elsewhere',
    undefined,
    undefined,
    draft.filePath
  )
  expect(moved).toMatchObject({ existingAnchorId: 'elsewhere' })
  const detached = syncWindowAfterAnchorDeletion(moved, draft.hostId, 'elsewhere')
  expect(detached).toMatchObject({
    existingAnchorId: null,
    range: null,
    selectedRawText: '',
    composer: original.composer
  })
  const rebound = moveInlineChatComposer(detached, {
    ...question,
    existingAnchorId: null,
    draftId: 'fresh',
    composer: undefined,
    selectedRawText: 'y'
  })
  expect(rebound).toMatchObject({
    draftId: 'fresh',
    selectedRawText: 'y',
    composer: original.composer
  })
})

it('carries the unsent question across a fresh selection but only retries the same request', () => {
  const selection = { ...draft, existingAnchorId: null, composer: undefined }
  const failed = {
    ...selection,
    composer: {
      ...draft.composer!,
      attempt: { clientOperationId: 'create', clientMessageId: 'message', pending: false }
    }
  }
  const same = moveInlineChatComposer(failed, {
    ...selection,
    draftId: 'retry',
    range: { ...draft.range! }
  })
  expect(same.composer?.attempt).toEqual(failed.composer.attempt)
  const rebound = moveInlineChatComposer(same, {
    ...selection,
    draftId: 'reselected',
    range: { ...draft.range! },
    selectedRawText: 'y'
  })
  expect(rebound).toMatchObject({
    draftId: 'reselected',
    selectedRawText: 'y',
    composer: { text: 'first [Image #1]', paths: ['/local/image.png'] }
  })
  expect(rebound.composer?.attempt).toBeUndefined()
  expect(rebound.composerId).not.toBe(same.composerId)
})

it('remaps real markers across a quoted console sample and local/uploaded image reordering', () => {
  const sample = '> [Image #1]\n`[Image #1]`\n```console\n> command\n[Image #1]\n```'
  const recovered = recoverInlineChatEdit(original.composer, 'codex', `${sample}\n[Image #1]`, [
    '/host/extra.png'
  ])
  expect(recovered.text).toBe(`typing\n\n${sample}\n[Image #2]`)
  const added = changeInlineChatPaths(recovered, { add: ['info.md', 'second.png'] })
  expect(added.text).toBe(`typing\n\n${sample}\n[Image #3]`)
  expect(changeInlineChatPaths(added, { remove: 0 }).text).toBe(`typing\n\n${sample}\n[Image #2]`)
})

it('preserves literal chip examples when removing a file or a numbered image', () => {
  const literal = '`[Image](orca-image:sample)` [Image](orca-image:local:1)'
  const input = { ...original.composer!, text: literal, paths: ['info.md'] }
  expect(changeInlineChatPaths(input, { remove: 0 }).text).toBe(literal)
  const images = {
    ...input,
    text: `${literal} [Image #1]/[Image #2]`,
    paths: ['info.md', 'first.png', 'second.png']
  }
  expect(changeInlineChatPaths(images, { remove: 1 }).text).toBe(`${literal} /[Image #1]`)
})

it('returns only the new image from a plain queued draft without consuming quoted or literal references', async () => {
  const {
    createNativeChatQueuedEditDraft,
    discardNativeChatQueuedEdit,
    handBackNativeChatQueuedEdit,
    nativeChatQueuedEditInput
  } = await import('@/components/native-chat/queue/editing/native-chat-queued-edit-draft')
  const { updateNativeChatComposerDraft } =
    await import('@/components/native-chat/drafts/native-chat-composer-draft-store')
  const literal =
    '`[Image](orca-image:sample)`\n> quoted [Image #1] / [Image #2]\n```\n[Image #2]\n```'
  let returned = original.composer!
  const edit = createNativeChatQueuedEditDraft(
    {
      kind: 'message',
      role: 'user',
      blocks: [
        { type: 'text', text: literal },
        { type: 'image-ref', path: 'kept.png' }
      ]
    },
    'inline',
    (text, images) => {
      returned = recoverInlineChatEdit(
        returned,
        'codex',
        text,
        images.map(({ path }) => path)
      )
      return true
    }
  )
  try {
    expect(nativeChatQueuedEditInput(edit, true, false).text).toBe(literal)
    updateNativeChatComposerDraft(
      edit.scopeKey,
      {
        text: `${literal}\nreal [Image #2]`,
        document: undefined,
        images: [...edit.initial.images, { id: 'extra', path: 'extra.png' }]
      },
      'immediate'
    )
    handBackNativeChatQueuedEdit(edit)
    expect(returned.text).toBe(`typing\n\n${literal}\nreal [Image #2]`)
    expect(returned.uploadedPaths).toEqual(['extra.png'])
  } finally {
    discardNativeChatQueuedEdit(edit)
  }
})

it('returns a queued edit to its own inactive composer, never to a reopened copy of the same session', () => {
  const fork = moveInlineChatComposer(original, {
    ...original,
    threadId: 'child',
    sessionId: 'child-session'
  })
  const recover = (win: typeof fork) =>
    changeInlineChatComposer(
      { inlineChatFloatingWindow: win, inlineChatHiddenByFileId: {} },
      original,
      (current) => recoverInlineChatEdit(current, 'codex', 'edited', ['/stored/extra.png'])
    )
  const updated = recover(fork).inlineChatFloatingWindow!
  expect(updated.composer).toBeUndefined()
  const restored = moveInlineChatComposer(updated, original)
  expect(restored.composer).toEqual({
    text: 'typing\n\nedited',
    paths: ['/local/image.png'],
    uploadedPaths: ['/stored/extra.png'],
    agent: 'codex',
    permission: 'ask'
  })
  const reopened = moveInlineChatComposer(null, { ...original, composer: undefined })
  expect(recover(reopened).inlineChatFloatingWindow).toBe(reopened)
})

it('keeps a surviving parked session through hidden merge, old-anchor removal and selected-thread deletion', () => {
  const other = moveInlineChatComposer(original, {
    ...original,
    threadId: 'other',
    sessionId: 'other-session',
    anchorId: 'other-anchor'
  })
  const hidden = { file: rememberInlineChatWindow(other) }
  const merged = transitionRememberedWindows(hidden, (win) =>
    syncWindowAfterAnchorMerge(win, 'local', 'anchor', 'survivor')
  )
  expect(hidden.file.parkedComposers?.[0].anchorId).toBe('anchor')
  expect(merged.file.parkedComposers?.[0].anchorId).toBe('survivor')
  const pruned = transitionRememberedWindows(merged, (win) =>
    syncWindowAfterAnchorDeletion(win, 'local', 'anchor')
  )
  const fallback = transitionRememberedWindows(pruned, (win) =>
    syncWindowAfterThreadDeletion(win, 'local', 'other-anchor', 'other', false)
  )
  expect(fallback.file).toMatchObject({
    mode: 'thread',
    sessionId: 'session',
    anchorId: 'survivor',
    composer: { text: 'typing', paths: ['/local/image.png'] }
  })
  expect(
    transitionRememberedWindows(fallback, (win) =>
      syncWindowAfterThreadDeletion(win, 'local', 'other-anchor', 'other', false)
    )
  ).toBe(fallback)
  expect(
    transitionRememberedWindows(fallback, (win) =>
      syncWindowAfterAnchorDeletion(win, 'local', 'survivor')
    )
  ).toEqual({})
})

it('settles only the matching intent after a verified path change and retains a failed send alongside a queued edit', () => {
  const pending = {
    ...original,
    composer: {
      ...original.composer!,
      attempt: { clientOperationId: 'send', clientMessageId: 'first', pending: true }
    }
  }
  const moved = syncWindowAfterAnchorMerge(pending, 'local', 'anchor', 'anchor', undefined, {
    filePath: 'moved.ts',
    viewTarget: { kind: 'folder' }
  })!
  const windows = { inlineChatFloatingWindow: moved, inlineChatHiddenByFileId: {} }
  expect(
    changeInlineChatComposer(windows, pending, (value) =>
      settleInlineChatComposer(value, undefined, 'other')
    )
  ).toBe(windows)
  const recovered = changeInlineChatComposer(windows, pending, (value) =>
    recoverInlineChatEdit(value, 'codex', 'check [Image #1] and `[Image #1]`', ['/host/extra.png'])
  )
  const accepted = changeInlineChatComposer({ ...windows, ...recovered }, pending, (value) =>
    settleInlineChatComposer(value, undefined, 'send')
  )
  expect(accepted.inlineChatFloatingWindow?.composer).toMatchObject({
    text: 'check [Image #1] and `[Image #1]`',
    paths: [],
    uploadedPaths: ['/host/extra.png']
  })
  const refused = changeInlineChatComposer({ ...windows, ...recovered }, pending, (value) =>
    settleInlineChatComposer(
      value,
      {
        ...pending.composer,
        attempt: { ...pending.composer.attempt, pending: false, error: 'refused' }
      },
      'send'
    )
  )
  const draft = refused.inlineChatFloatingWindow!.composer!
  expect(draft.text).toBe('typing\n\ncheck [Image #2] and `[Image #1]`')
  expect(draft.error).toBe('refused')
  expect(draft.attempt).toBeUndefined()
  expect(changeInlineChatPaths(draft, { remove: 0 }).text).toBe(
    'typing\n\ncheck [Image #1] and `[Image #1]`'
  )
})
