import { afterEach, expect, it, vi } from 'vitest'
import { createTestStore } from '@/store/testing/app-store-test-fixture'
import {
  canCloseWithIsolatedDrafts,
  discardIsolatedDraft,
  isolatedDraftReviewOpen,
  isolatedDrafts,
  isolateEditorDraft,
  setIsolatedDraftReviewOpen
} from '@/runtime/workspace-layout/frames/editor-draft-quarantine'
import { prepareWindowCloseCheckpoint } from './window-close-request-coordinator'

afterEach(() => {
  isolatedDrafts().forEach(discardIsolatedDraft)
  vi.unstubAllGlobals()
})

it('vetoes an already staged close if the last editor becomes isolated, until every exact copy is discarded', async () => {
  const store = createTestStore()
  const file = {
    id: '/work/a.ts',
    worktreeId: 'repo::/work',
    filePath: '/work/a.ts',
    relativePath: 'a.ts',
    language: 'typescript',
    mode: 'edit' as const,
    isDirty: true
  }
  const tab = {
    id: 'tab',
    entityId: file.id,
    worktreeId: file.worktreeId,
    groupId: 'group',
    contentType: 'editor' as const,
    label: 'a.ts',
    customLabel: null,
    color: null,
    sortOrder: 0,
    createdAt: 1
  }
  const isolate = (text: string): void => {
    store.setState({ openFiles: [file], editorDrafts: { [file.id]: text } })
    const before = store.getState()
    store.setState({ openFiles: [], editorDrafts: {} })
    isolateEditorDraft(before, tab, store.getState())
  }
  const durable = Promise.withResolvers<void>()
  const target = Object.assign(new EventTarget(), {
    api: { app: { awaitBeforeUnloadCheckpoint: () => durable.promise } }
  })
  vi.stubGlobal('window', target)
  const closing = prepareWindowCloseCheckpoint()
  const duplicate = prepareWindowCloseCheckpoint()
  isolate('')
  durable.resolve()
  expect(await closing).toBe(false)
  expect(await duplicate).toBeNull()
  expect(isolatedDraftReviewOpen()).toBe(true)
  const first = isolatedDrafts()[0]!
  setIsolatedDraftReviewOpen(false)
  expect(isolatedDrafts().map((entry) => entry.text)).toEqual([''])
  expect(canCloseWithIsolatedDrafts()).toBe(false)
  expect(isolatedDraftReviewOpen()).toBe(true)
  isolate('next')
  discardIsolatedDraft(first)
  discardIsolatedDraft(first)
  expect(isolatedDrafts().map((entry) => entry.text)).toEqual(['next'])
  expect(await prepareWindowCloseCheckpoint()).toBe(false)
  discardIsolatedDraft(isolatedDrafts()[0]!)
  expect(isolatedDraftReviewOpen()).toBe(false)
  expect(await prepareWindowCloseCheckpoint()).toBe(true)
})
