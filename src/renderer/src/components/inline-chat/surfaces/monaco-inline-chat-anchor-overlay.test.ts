// @vitest-environment happy-dom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { editor as monacoEditor, IDisposable, IRange } from 'monaco-editor'
import { EditorOption } from 'monaco-editor/esm/vs/editor/common/standalone/standaloneEnums.js'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import type {
  InlineChatThreadLiveState,
  ResolvedInlineAnchor,
  ResolvedInlineChatThread,
  ResolveInlineChatsForFileResult
} from '../../../../../shared/inline-chat/inline-chat-types'
import { useAppStore } from '@/store/index'
import type { OpenFile } from '@/store/slices/editor/types/open-file'
import { buildInlineChatFileResolutionKey } from '@/store/slices/inline-chat/inline-chat-store-keys'
import type {
  InlineChatFileResolutionEntry,
  InlineChatFileResolutionRequest,
  InlineChatFloatingWindowState,
  ResolveInlineChatFileInput
} from '@/store/slices/inline-chat/inline-chat-store-types'
import { makeWorktree } from '@/store/slices/worktrees/worktree.test-fixture'
import {
  clearInlineChatLoadCoordinatorForTests,
  recordResolvedInlineChatBaseline
} from '../inline-chat-drawer-load-coordinator'
import { computeMutableInlineChatBaselineKey } from '../inline-chat-drawer-baseline-state'
import {
  buildMonacoInlineChatDecorations,
  clampInlineChatAnchorRangeToModel,
  computeInlineChatGlyphBadgeGeometry,
  pickMonacoLineAnchorTarget
} from './monaco-inline-chat-anchor-geometry'
import {
  installMonacoInlineChatAnchorOverlay,
  type MonacoInlineChatAnchorEditor,
  type MonacoInlineChatBadgeClickPayload
} from './monaco-inline-chat-anchor-overlay'
import {
  useMonacoInlineChatAnchors,
  type UseMonacoInlineChatAnchorsParams
} from './use-monaco-inline-chat-anchors'

const BASE_TIME = 1_700_000_000_000

function makeThread(
  anchorId: string,
  threadId: string,
  overrides: Partial<ResolvedInlineChatThread> = {}
): ResolvedInlineChatThread {
  return {
    threadId,
    anchorId,
    sessionId: `session-${threadId}`,
    parentThreadId: null,
    forkSourceItemId: null,
    forkKind: 'root',
    originWorkspaceId: 'ws-1',
    originWorktreeIdentityKey: 'wt-1',
    isForeignWorktree: false,
    agentId: 'claude',
    supportsPermissionMode: true,
    liveState: 'idle',
    title: `Thread ${threadId}`,
    messageCount: 1,
    createdAt: BASE_TIME,
    updatedAt: BASE_TIME,
    ...overrides
  }
}

function badgeLinesOf(root: HTMLElement): string[] {
  return Array.from(root.querySelectorAll<HTMLButtonElement>('.orca-inline-chat-glyph-badge')).map(
    (b) => b.dataset.inlineChatLine ?? ''
  )
}

function makeAnchor(args: {
  readonly anchorId: string
  readonly startLine: number
  readonly startCol?: number
  readonly endLine?: number
  readonly endCol?: number
  readonly threads?: ResolvedInlineChatThread[]
  readonly liveStates?: readonly InlineChatThreadLiveState[]
  readonly unanchored?: boolean
}): ResolvedInlineAnchor {
  const { anchorId, startLine, startCol = 1, endLine = startLine, endCol = startCol + 5 } = args
  const threads =
    args.threads ??
    (args.liveStates ?? ['idle']).map((liveState, index) =>
      makeThread(anchorId, `${anchorId}-t${index + 1}`, {
        liveState,
        createdAt: BASE_TIME + index,
        updatedAt: BASE_TIME + index
      })
    )
  const resolution: ResolvedInlineAnchor['resolution'] = args.unanchored
    ? { kind: 'unanchored', reason: 'modified-in-working-tree' }
    : {
        kind: 'anchored',
        currentStartLine: startLine,
        currentStartCol: startCol,
        currentEndLine: endLine,
        currentEndCol: endCol
      }
  return {
    anchorId,
    anchorKind: 'commit',
    uncommittedSource: null,
    originCommitSha: 'abc1234',
    originCommitSubject: 'Commit',
    originCommitTimestamp: BASE_TIME,
    baseCommitSha: null,
    anchorFilePath: 'src/demo.ts',
    originalRange: { startLine, startCol, endLine, endCol },
    selectedRawText: 'const x = 1',
    selectedVisibleText: null,
    visibleTextOccurrence: null,
    mdBlockStartLine: null,
    mdBlockEndLine: null,
    isFromHistoricalCommit: false,
    isAncestorCommit: true,
    resolution,
    threads
  }
}

function makeFloatingWindow(
  overrides: Partial<Extract<InlineChatFloatingWindowState, { mode: 'thread' }>>
): InlineChatFloatingWindowState {
  return {
    mode: 'thread',
    hostId: LOCAL_EXECUTION_HOST_ID,
    worktree: '/repo',
    worktreeId: 'wt-1',
    fileId: 'file-1',
    filePath: 'src/demo.ts',
    viewTarget: { kind: 'working-tree', headSha: null },
    resolutionKey: null,
    surfaceKind: 'monaco-file',
    anchorId: 'a1',
    threadId: 't-1',
    sessionId: 's-1',
    anchorSnapshot: null,
    anchorRect: null,
    historyOnly: false,
    ...overrides
  }
}

const range = (sL: number, sC: number, eL: number, eC: number): IRange => ({
  startLineNumber: sL,
  startColumn: sC,
  endLineNumber: eL,
  endColumn: eC
})

const installOverlay = (
  editor: MonacoInlineChatAnchorEditor,
  onBadgeClick: (payload: MonacoInlineChatBadgeClickPayload) => void = vi.fn()
) => installMonacoInlineChatAnchorOverlay({ editor, onBadgeClick })

function createFakeModel(lines: string[]) {
  let current = [...lines]
  return {
    getLineCount: () => current.length,
    getLineMaxColumn: (lineNumber: number) => (current[lineNumber - 1]?.length ?? 0) + 1,
    setLines: (nextLines: string[]) => void (current = [...nextLines])
  }
}

function createEmitter() {
  const listeners = new Set<() => void>()
  return {
    subscribe: (listener: () => void): IDisposable => {
      listeners.add(listener)
      return { dispose: () => void listeners.delete(listener) }
    },
    fire: () => listeners.forEach((fn) => fn())
  }
}

function createFakeMonacoEditor(opts?: {
  readonly lines?: string[]
  readonly glyphMargin?: boolean
  readonly lineHeight?: number
  readonly viewportHeight?: number
  readonly visibleRanges?: IRange[]
}) {
  const domNode = document.createElement('div')
  document.body.appendChild(domNode)
  const model = createFakeModel(
    opts?.lines ?? Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i + 1}`)
  )
  let glyphMargin = opts?.glyphMargin ?? false
  let lineHeight = opts?.lineHeight ?? 19
  const viewportHeight = opts?.viewportHeight ?? 400
  let scrollTop = 0
  let visibleRanges: IRange[] = opts?.visibleRanges ?? [range(1, 1, 20, 1)]
  let currentDecorations: monacoEditor.IModelDeltaDecoration[] = []
  let laneCount = 1
  const updateOptionsCalls: monacoEditor.IEditorOptions[] = []
  const ev = {
    scroll: createEmitter(),
    layout: createEmitter(),
    model: createEmitter(),
    content: createEmitter(),
    config: createEmitter(),
    hidden: createEmitter(),
    dispose: createEmitter()
  }
  const updateLanes = (next: readonly monacoEditor.IModelDeltaDecoration[]): void => {
    const prev = laneCount
    currentDecorations = [...next]
    const lanes = next
      .map((d) => d.options.glyphMargin?.position)
      .filter((p): p is number => typeof p === 'number')
    laneCount = Math.max(1, new Set(lanes).size)
    if (laneCount !== prev) {
      ev.layout.fire()
    }
  }

  const editor: MonacoInlineChatAnchorEditor = {
    createDecorationsCollection: (initial) => {
      currentDecorations = initial ? [...initial] : []
      return {
        set: (next) => {
          updateLanes(next)
          return currentDecorations.map((_, idx) => `d-${idx}`)
        },
        clear: () => updateLanes([])
      }
    },
    getDomNode: () => domNode,
    getLayoutInfo: () => ({
      glyphMarginLeft: 0,
      glyphMarginWidth: glyphMargin ? laneCount * lineHeight : 0,
      height: viewportHeight
    }),
    getModel: () => model,
    getOption: (id) => (id === EditorOption.glyphMargin ? glyphMargin : lineHeight),
    getScrollTop: () => scrollTop,
    getTopForLineNumber: (lineNumber: number) => (lineNumber - 1) * lineHeight,
    getVisibleRanges: () => visibleRanges,
    updateOptions: (next) => {
      updateOptionsCalls.push(next)
      if (typeof next.glyphMargin === 'boolean' && next.glyphMargin !== glyphMargin) {
        glyphMargin = next.glyphMargin
        ev.config.fire()
        ev.layout.fire()
      }
    },
    onDidChangeConfiguration: ev.config.subscribe,
    onDidChangeModel: ev.model.subscribe,
    onDidChangeModelContent: ev.content.subscribe,
    onDidDispose: ev.dispose.subscribe,
    onDidLayoutChange: ev.layout.subscribe,
    onDidScrollChange: ev.scroll.subscribe,
    onDidChangeHiddenAreas: ev.hidden.subscribe
  }

  return {
    editor,
    domNode,
    getDecorations: () => currentDecorations,
    getGlyphMargin: () => glyphMargin,
    getUpdateOptionsCalls: () => updateOptionsCalls,
    setLineHeight: (next: number) => {
      if (next !== lineHeight) {
        lineHeight = next
        ev.config.fire()
        ev.layout.fire()
      }
    },
    setScrollTop: (next: number) => {
      scrollTop = next
      ev.scroll.fire()
    },
    setVisibleRanges: (next: IRange[]) => {
      visibleRanges = next
      ev.hidden.fire()
    },
    editLines: (nextLines: string[]) => {
      model.setLines(nextLines)
      ev.content.fire()
    },
    cleanupDom: () => domNode.remove()
  }
}

describe('Monaco inline-chat anchor geometry & overlay', () => {
  it('clamps stale/out-of-bounds ranges safely and applies active vs inactive highlight classes', () => {
    const model = createFakeModel(['abc', '', 'defgh'])
    const clamp = (sL: number, sC: number, eL: number, eC: number) =>
      clampInlineChatAnchorRangeToModel(model, {
        kind: 'anchored',
        currentStartLine: sL,
        currentStartCol: sC,
        currentEndLine: eL,
        currentEndCol: eC
      })
    expect(
      clampInlineChatAnchorRangeToModel(model, {
        kind: 'unanchored',
        reason: 'modified-in-working-tree'
      })
    ).toBeNull()
    expect(clamp(-4, Number.NaN, 99, 500)).toEqual(range(1, 1, 3, 6))
    // Collapsed single-line range expands to 1 character when non-empty, stays [1,1) on empty line.
    expect(clamp(1, 4, 1, 2)).toEqual(range(1, 3, 1, 4))
    expect(clamp(2, 5, 2, 5)).toEqual(range(2, 1, 2, 1))

    const decos = buildMonacoInlineChatDecorations({
      model,
      anchors: [
        makeAnchor({ anchorId: 'a1', startLine: 1, startCol: 1, endCol: 4 }),
        makeAnchor({ anchorId: 'a2', startLine: 3, startCol: 2, endCol: 5 }),
        makeAnchor({ anchorId: 'a3', startLine: 2, unanchored: true })
      ],
      activeAnchorId: 'a2'
    })
    expect(decos).toHaveLength(2)
    expect(decos[0]?.options.inlineClassName).toBe('inline-chat-anchor-highlight')
    expect(decos[1]?.options.inlineClassName).toBe('inline-chat-anchor-highlight-active')
  })

  it('filters badges via getVisibleRanges for hideUnchangedRegions and re-syncs on hidden area, scroll, and content changes', () => {
    const fake = createFakeMonacoEditor({
      visibleRanges: [range(1, 1, 3, 1), range(15, 1, 18, 1)]
    })
    const handle = installOverlay(fake.editor)
    const anchors = [
      makeAnchor({ anchorId: 'a-top', startLine: 2 }),
      makeAnchor({ anchorId: 'a-hidden', startLine: 8 }),
      makeAnchor({ anchorId: 'a-bottom', startLine: 16 })
    ]
    handle.update({ enabled: true, anchors, activeAnchorId: null })
    expect(badgeLinesOf(fake.domNode)).toEqual(['2', '16'])

    // Expanding the hidden region reveals line 8 immediately.
    fake.setVisibleRanges([range(1, 1, 18, 1)])
    expect(badgeLinesOf(fake.domNode)).toEqual(['2', '8', '16'])

    // Scrolling past line 2 hides it from viewport.
    fake.setScrollTop(100)
    expect(badgeLinesOf(fake.domNode)).toEqual(['8', '16'])

    // Shrinking model lines clamps line 16 down to line 5 and updates decorations + badges.
    fake.setScrollTop(0)
    fake.editLines(['1', '2', '3', '4', '5'])
    expect(badgeLinesOf(fake.domNode)).toEqual(['2', '5'])

    handle.dispose()
    fake.cleanupDom()
  })

  it('groups same-line anchors into one badge with summed thread count, 99+ cap, and pending-dot priority', () => {
    const fake = createFakeMonacoEditor()
    const handle = installOverlay(fake.editor)
    const manyThreads = Array.from({ length: 100 }, (_, i) => makeThread('a-many', `t-${i}`))
    handle.update({
      enabled: true,
      anchors: [
        makeAnchor({
          anchorId: 'a-right',
          startLine: 4,
          startCol: 8,
          endCol: 12,
          liveStates: ['working']
        }),
        makeAnchor({
          anchorId: 'a-left',
          startLine: 4,
          startCol: 2,
          endCol: 5,
          liveStates: ['idle', 'waiting-approval']
        }),
        makeAnchor({ anchorId: 'a-working', startLine: 6, liveStates: ['working'] }),
        makeAnchor({ anchorId: 'a-idle', startLine: 8, liveStates: ['idle'] }),
        makeAnchor({ anchorId: 'a-many', startLine: 10, threads: manyThreads })
      ],
      activeAnchorId: 'a-right'
    })

    const [b0, b1, b2, b3] = Array.from(
      fake.domNode.querySelectorAll<HTMLButtonElement>('.orca-inline-chat-glyph-badge')
    )
    expect([b0, b1, b2, b3].every(Boolean)).toBe(true)

    // Line 4 merges both anchors (2 + 1 = 3 threads), ordered by column, waiting-approval wins, active highlighted.
    expect(b0?.dataset.inlineChatLine).toBe('4')
    expect(b0?.textContent).toBe('3')
    expect(b0?.dataset.inlineChatAnchorIds).toBe('a-left,a-right')
    expect(b0?.dataset.inlineChatPending).toBe('waiting-approval')
    expect(b0?.dataset.inlineChatActive).toBe('true')
    expect(b0?.classList.contains('orca-inline-chat-glyph-badge-active')).toBe(true)
    expect(b0?.querySelector('.orca-inline-chat-glyph-badge-dot')).not.toBeNull()
    expect(b1?.dataset.inlineChatPending).toBe('working')
    expect(b1?.querySelector('.orca-inline-chat-glyph-badge-dot')).not.toBeNull()
    expect(b2?.dataset.inlineChatPending).toBeUndefined()
    expect(b2?.querySelector('.orca-inline-chat-glyph-badge-dot')).toBeNull()
    expect(b3?.textContent).toBe('99+')
    expect(b3?.dataset.inlineChatThreadCount).toBe('100')

    handle.dispose()
    fake.cleanupDom()
  })

  it('keeps glyph badge strictly disjoint from .orca-diff-comment-add-btn and reacts to dynamic "+" insertion', async () => {
    // Pre-layout guard: when 19px gutter is occupied by review "+" at [4, 22], render nothing until Monaco expands lanes.
    expect(
      computeInlineChatGlyphBadgeGeometry({
        glyphMarginLeft: 0,
        glyphMarginWidth: 19,
        lineTop: 19,
        lineHeight: 19,
        viewportHeight: 400,
        reviewPlusBounds: { left: 4, width: 18 }
      })
    ).toBeNull()

    const fake = createFakeMonacoEditor({ lineHeight: 19 })
    const plusButton = document.createElement('button')
    plusButton.className = 'orca-diff-comment-add-btn'
    plusButton.style.left = '4px'
    plusButton.style.width = '18px'
    fake.domNode.appendChild(plusButton)

    const handle = installOverlay(fake.editor)
    handle.update({
      enabled: true,
      anchors: [makeAnchor({ anchorId: 'a1', startLine: 3 })],
      activeAnchorId: null
    })

    const spacerLanes = () =>
      fake
        .getDecorations()
        .map((d) => d.options.glyphMargin?.position)
        .filter((p): p is number => typeof p === 'number')
    const badgeBounds = () => {
      const el = fake.domNode.querySelector<HTMLButtonElement>('.orca-inline-chat-glyph-badge')
      expect(el).not.toBeNull()
      const left = Number.parseFloat(el?.style.left ?? '0')
      return { left, right: left + Number.parseFloat(el?.style.width ?? '0') }
    }

    // 19px lineHeight uses 2-lane spacers [1, 3] -> glyphMarginWidth = 38px; badge sits strictly right of [4, 22].
    expect(spacerLanes()).toEqual([1, 3])
    expect(badgeBounds().left).toBeGreaterThanOrEqual(22)
    expect(badgeBounds().right).toBeLessThanOrEqual(38)

    // Compact 16px lineHeight requires 3-lane spacers [1, 2, 3] -> glyphMarginWidth = 48px.
    fake.setLineHeight(16)
    expect(spacerLanes()).toEqual([1, 2, 3])
    expect(badgeBounds().left).toBeGreaterThanOrEqual(22)
    expect(badgeBounds().right).toBeLessThanOrEqual(48)

    // Removing the review "+" button drops lane spacers via MutationObserver.
    plusButton.remove()
    await Promise.resolve()
    expect(spacerLanes()).toEqual([])

    handle.dispose()
    fake.cleanupDom()
  })

  it('isolates pointerdown/mousedown events from editor drag handlers and picks the right target thread on click', () => {
    const fake = createFakeMonacoEditor()
    const clicks: MonacoInlineChatBadgeClickPayload[] = []
    const handle = installOverlay(fake.editor, (payload) => clicks.push(payload))
    const parentPointerDown = vi.fn()
    const parentMouseDown = vi.fn()
    const parentClick = vi.fn()
    fake.domNode.addEventListener('pointerdown', parentPointerDown)
    fake.domNode.addEventListener('mousedown', parentMouseDown)
    fake.domNode.addEventListener('click', parentClick)

    const anchorA = makeAnchor({
      anchorId: 'a1',
      startLine: 5,
      threads: [makeThread('a1', 't-idle', { liveState: 'idle', updatedAt: BASE_TIME + 50 })]
    })
    const anchorB = makeAnchor({
      anchorId: 'a2',
      startLine: 5,
      startCol: 10,
      threads: [
        makeThread('a2', 't-wait', { liveState: 'waiting-approval', updatedAt: BASE_TIME + 10 })
      ]
    })
    handle.update({ enabled: true, anchors: [anchorA, anchorB], activeAnchorId: null })

    const badge = fake.domNode.querySelector<HTMLButtonElement>('.orca-inline-chat-glyph-badge')
    expect(badge).not.toBeNull()
    const pointerEvent = new Event('pointerdown', { bubbles: true, cancelable: true })
    const mouseEvent = new Event('mousedown', { bubbles: true, cancelable: true })
    badge?.dispatchEvent(pointerEvent)
    badge?.dispatchEvent(mouseEvent)
    badge?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))

    expect(pointerEvent.defaultPrevented).toBe(true)
    expect(mouseEvent.defaultPrevented).toBe(true)
    expect(parentPointerDown).not.toHaveBeenCalled()
    expect(parentMouseDown).not.toHaveBeenCalled()
    expect(parentClick).not.toHaveBeenCalled()
    expect(clicks).toHaveLength(1)
    expect(clicks[0]?.lineNumber).toBe(5)
    expect(clicks[0]?.anchors.map((a) => a.anchorId)).toEqual(['a1', 'a2'])

    // Target selection prefers waiting-approval over idle, unless an open floating window matches anchorA.
    expect(
      pickMonacoLineAnchorTarget([anchorA, anchorB], LOCAL_EXECUTION_HOST_ID, null)?.thread.threadId
    ).toBe('t-wait')
    const openWindow = makeFloatingWindow({
      anchorId: 'a1',
      threadId: 't-idle',
      sessionId: 'session-t-idle',
      anchorSnapshot: anchorA
    })
    expect(
      pickMonacoLineAnchorTarget([anchorA, anchorB], LOCAL_EXECUTION_HOST_ID, openWindow)?.thread
        .threadId
    ).toBe('t-idle')

    handle.dispose()
    fake.cleanupDom()
  })

  it('toggles glyphMargin on demand, defends against external clobbering, and restores prior value cleanly', () => {
    const fake = createFakeMonacoEditor({ glyphMargin: false })
    const handle = installOverlay(fake.editor)
    const anchored = [makeAnchor({ anchorId: 'a1', startLine: 2 })]
    const unanchored = [makeAnchor({ anchorId: 'a-unanchored', startLine: 2, unanchored: true })]

    // Disabled or unanchored items never force glyphMargin.
    handle.update({ enabled: false, anchors: anchored, activeAnchorId: null })
    expect(fake.getGlyphMargin()).toBe(false)
    handle.update({ enabled: true, anchors: unanchored, activeAnchorId: null })
    expect(fake.getGlyphMargin()).toBe(false)
    expect(fake.getUpdateOptionsCalls()).toHaveLength(0)

    // Enabling with an anchored item turns glyphMargin on, and external clobbering is reasserted.
    handle.update({ enabled: true, anchors: anchored, activeAnchorId: null })
    expect(fake.getGlyphMargin()).toBe(true)
    fake.editor.updateOptions({ glyphMargin: false })
    expect(fake.getGlyphMargin()).toBe(true)

    // Clearing anchors restores glyphMargin back to false and empties DOM badges.
    handle.update({ enabled: true, anchors: [], activeAnchorId: null })
    expect(fake.getGlyphMargin()).toBe(false)
    expect(fake.getDecorations()).toHaveLength(0)
    expect(fake.domNode.querySelectorAll('.orca-inline-chat-glyph-badge')).toHaveLength(0)

    // Re-enabling then disposing also restores glyphMargin to false and removes the layer.
    handle.update({ enabled: true, anchors: anchored, activeAnchorId: null })
    expect(fake.getGlyphMargin()).toBe(true)
    handle.dispose()
    expect(fake.getGlyphMargin()).toBe(false)
    expect(fake.domNode.querySelector('.orca-inline-chat-glyph-layer')).toBeNull()
    fake.cleanupDom()

    // When editor already started with glyphMargin: true, clearing anchors leaves it true.
    const preEnabled = createFakeMonacoEditor({ glyphMargin: true })
    const preHandle = installOverlay(preEnabled.editor)
    preHandle.update({ enabled: true, anchors: anchored, activeAnchorId: null })
    preHandle.update({ enabled: true, anchors: [], activeAnchorId: null })
    expect(preEnabled.getGlyphMargin()).toBe(true)
    expect(preEnabled.getUpdateOptionsCalls()).toHaveLength(0)
    preHandle.dispose()
    preEnabled.cleanupDom()
  })

  it('focuses badge on primary pointerdown/click without leaking and reuses the DOM button in place across updates and scroll', () => {
    const fake = createFakeMonacoEditor()
    const paneHost = document.createElement('div')
    document.body.appendChild(paneHost)
    paneHost.appendChild(fake.domNode)
    const captureFocus = vi.fn()
    const bubblePointerDown = vi.fn()
    paneHost.addEventListener('focus', captureFocus, true)
    fake.domNode.addEventListener('pointerdown', bubblePointerDown)

    let focusedOnClick = false
    let lastClickedState: InlineChatThreadLiveState | null = null
    const handle = installMonacoInlineChatAnchorOverlay({
      editor: fake.editor,
      onBadgeClick: (payload) => {
        focusedOnClick =
          document.activeElement?.classList.contains('orca-inline-chat-glyph-badge') === true
        lastClickedState = payload.anchors[0]?.threads[0]?.liveState ?? null
      }
    })
    const anchor = makeAnchor({ anchorId: 'a1', startLine: 4, liveStates: ['idle'] })
    handle.update({ enabled: true, anchors: [anchor], activeAnchorId: null })
    const badge = fake.domNode.querySelector<HTMLButtonElement>('.orca-inline-chat-glyph-badge')
    expect(badge).not.toBeNull()
    const onBlur = vi.fn()
    badge?.addEventListener('blur', onBlur)

    // Primary pointerdown synchronously focuses badge (triggering pane onFocusCapture) while blocking bubble drag.
    badge?.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 })
    )
    expect(document.activeElement).toBe(badge)
    expect(captureFocus).toHaveBeenCalledTimes(1)
    expect(bubblePointerDown).not.toHaveBeenCalled()

    // Mid-press activeAnchorId flip, liveState change, and scroll reuse the exact same button with zero blur/focus churn.
    const nextAnchor = makeAnchor({ anchorId: 'a1', startLine: 4, liveStates: ['working'] })
    handle.update({ enabled: true, anchors: [nextAnchor], activeAnchorId: 'a1' })
    fake.setScrollTop(10)
    const reused = fake.domNode.querySelector<HTMLButtonElement>('.orca-inline-chat-glyph-badge')
    expect(reused).toBe(badge)
    expect(badge?.isConnected).toBe(true)
    expect(document.activeElement).toBe(badge)
    expect(onBlur).not.toHaveBeenCalled()
    expect(captureFocus).toHaveBeenCalledTimes(1)
    expect(reused?.dataset.inlineChatPending).toBe('working')
    expect(reused?.dataset.inlineChatActive).toBe('true')

    // Secondary pointerdown does not steal focus; click defensively refocuses and reads updated entry.badge dynamically.
    badge?.blur()
    badge?.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 2 })
    )
    expect(document.activeElement).not.toBe(badge)
    badge?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    expect(focusedOnClick).toBe(true)
    expect(lastClickedState).toBe('working')
    expect(document.activeElement).toBe(badge)

    handle.dispose()
    paneHost.remove()
  })
})

describe('useMonacoInlineChatAnchors baseline reconciliation and controlled active state', () => {
  const initialState = useAppStore.getState()
  const HEAD_SHA = 'a'.repeat(40)

  afterEach(() => {
    cleanup()
    clearInlineChatLoadCoordinatorForTests()
    useAppStore.setState(initialState, true)
  })

  it('suppresses stale null/mismatched baselines, reconciles post-save and fallback entries, and scopes controlled active state', async () => {
    clearInlineChatLoadCoordinatorForTests()
    const fake = createFakeMonacoEditor()
    const wt = makeWorktree({ id: 'wt-hook', path: '/repo/wt-hook', repoId: 'repo-1' })
    const openFile: OpenFile = {
      id: 'file-hook',
      filePath: '/repo/wt-hook/src/demo.ts',
      relativePath: 'src/demo.ts',
      worktreeId: 'wt-hook',
      language: 'typescript',
      isDirty: false,
      mode: 'edit'
    }
    const baseReq: InlineChatFileResolutionRequest = {
      hostId: LOCAL_EXECUTION_HOST_ID,
      worktree: 'id:wt-hook',
      filePath: 'src/demo.ts',
      viewTarget: { kind: 'working-tree', headSha: HEAD_SHA },
      includeNonAncestorUnanchored: false
    }
    const includeOtherReq: InlineChatFileResolutionRequest = {
      ...baseReq,
      includeNonAncestorUnanchored: true
    }
    const defaultKey = buildInlineChatFileResolutionKey(baseReq)
    const includeOtherKey = buildInlineChatFileResolutionKey(includeOtherReq)
    const makeResult = (line: number): ResolveInlineChatsForFileResult => ({
      repoIdentity: { kind: 'git', repoCommonDirKey: 'repo:hook', remoteKeys: [] },
      anchored: [makeAnchor({ anchorId: 'a1', startLine: line })],
      unanchored: [],
      hasHiddenNonAncestorUnanchored: false,
      renameLimitExceeded: false,
      renameLookupTimedOut: false
    })
    const makeReadyEntry = (
      key: string,
      request: InlineChatFileResolutionRequest,
      result: ResolveInlineChatsForFileResult
    ): InlineChatFileResolutionEntry => ({
      key,
      request,
      status: 'ready',
      stale: false,
      result,
      error: null,
      generation: 1,
      updatedAt: BASE_TIME
    })
    const pending: ((line: number) => void)[] = []
    const resolveSpy = vi.fn((input: ResolveInlineChatFileInput) => {
      const request: InlineChatFileResolutionRequest = {
        ...input,
        hostId: input.hostId ?? LOCAL_EXECUTION_HOST_ID,
        includeNonAncestorUnanchored: input.includeNonAncestorUnanchored ?? false
      }
      const key = buildInlineChatFileResolutionKey(request)
      return new Promise<ResolveInlineChatsForFileResult>((res) => {
        pending.push((line: number) => {
          const result = makeResult(line)
          useAppStore.setState((s) => ({
            inlineChatFileResolutions: {
              ...s.inlineChatFileResolutions,
              [key]: makeReadyEntry(key, request, result)
            }
          }))
          res(result)
        })
      })
    })
    const baselineKeyOf = (text: string) =>
      computeMutableInlineChatBaselineKey({
        viewTarget: baseReq.viewTarget,
        baselineText: text,
        diskSignature: undefined
      })
    recordResolvedInlineChatBaseline(defaultKey, baselineKeyOf('v1'))
    useAppStore.setState({
      worktreesByRepo: { 'repo-1': [wt] },
      openFiles: [openFile],
      gitStatusHeadByWorktree: { 'wt-hook': HEAD_SHA },
      inlineChatCapabilitiesByHost: {
        [LOCAL_EXECUTION_HOST_ID]: { supported: true }
      },
      inlineChatFileResolutions: {
        [defaultKey]: makeReadyEntry(defaultKey, baseReq, makeResult(10))
      },
      inlineChatFloatingWindow: null,
      resolveInlineChatFile: resolveSpy,
      ensureInlineChatRepoSubscribed: vi.fn(() => () => {})
    })

    const badgeLines = () => badgeLinesOf(fake.domNode)
    const baseProps = {
      editor: fake.editor,
      relativePath: 'src/demo.ts',
      fileId: 'file-hook',
      worktreeId: 'wt-hook'
    }
    const flushResolve = async (line: number): Promise<void> => {
      await act(async () => {
        pending.shift()?.(line)
        await Promise.resolve()
        await Promise.resolve()
      })
    }

    // 1) Clean stale file (baselineText: null) suppresses stale line 10 highlights & badges.
    const hook = renderHook<void, UseMonacoInlineChatAnchorsParams>(
      (props) => useMonacoInlineChatAnchors(props),
      { initialProps: { ...baseProps, baselineText: null, liveText: 'v1' } }
    )
    expect(badgeLines()).toEqual([])

    // 2) Matching trusted baseline renders line 10 with 0 redundant RPCs.
    hook.rerender({ ...baseProps, baselineText: 'v1', liveText: 'v1' })
    expect(badgeLines()).toEqual(['10'])
    expect(resolveSpy).toHaveBeenCalledTimes(0)

    // 3) Post-save baseline change ('v2') suppresses pre-save line 10 while reconciling, then paints line 15.
    hook.rerender({ ...baseProps, baselineText: 'v2', liveText: 'v2' })
    expect(badgeLines()).toEqual([])
    expect(pending).toHaveLength(1)
    await flushResolve(15)
    expect(badgeLines()).toEqual(['15'])

    const setStore = (patch: Partial<ReturnType<typeof useAppStore.getState>>) =>
      act(async () => {
        useAppStore.setState(patch)
        await Promise.resolve()
      })

    // 4) Fallback cache hit (includeOtherKey) reconciles when baseline advances to 'v3' instead of freezing.
    recordResolvedInlineChatBaseline(includeOtherKey, baselineKeyOf('v2'))
    await setStore({
      inlineChatFileResolutions: {
        [includeOtherKey]: makeReadyEntry(includeOtherKey, includeOtherReq, makeResult(15))
      }
    })
    expect(badgeLines()).toEqual(['15'])
    expect(pending).toHaveLength(0)

    hook.rerender({ ...baseProps, baselineText: 'v3', liveText: 'v3' })
    expect(badgeLines()).toEqual([])
    expect(pending).toHaveLength(1)
    await flushResolve(18)
    expect(badgeLines()).toEqual(['18'])

    // 5) Controlled params.anchors mode opens floating window without onOpenLineAnchors (0 RPCs) and scopes active state.
    const openWindowSpy = vi.fn()
    const callsBeforeControlled = resolveSpy.mock.calls.length
    useAppStore.setState({ openInlineChatFloatingWindow: openWindowSpy })
    const explicitAnchor = makeAnchor({ anchorId: 'a-ctrl', startLine: 4 })
    hook.rerender({ ...baseProps, runtimeEnvironmentId: null, anchors: [explicitAnchor] })
    expect(resolveSpy).toHaveBeenCalledTimes(callsBeforeControlled)
    const ctrlBadge = () =>
      fake.domNode.querySelector<HTMLButtonElement>('.orca-inline-chat-glyph-badge')
    const clickCtrlBadge = () =>
      ctrlBadge()?.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
    const expectCtrlOpen = (resolutionKey: string) =>
      expect(openWindowSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          worktreeId: 'wt-hook',
          filePath: 'src/demo.ts',
          anchorId: 'a-ctrl',
          resolutionKey
        })
      )
    clickCtrlBadge()
    expectCtrlOpen(defaultKey)

    // Controlled click falls back to cached includeOtherKey when defaultKey is absent, else defaultKey (0 RPCs).
    useAppStore.setState({
      inlineChatFileResolutions: {
        [includeOtherKey]: makeReadyEntry(includeOtherKey, includeOtherReq, makeResult(4))
      }
    })
    openWindowSpy.mockClear()
    clickCtrlBadge()
    expectCtrlOpen(includeOtherKey)
    useAppStore.setState({ inlineChatFileResolutions: {} })
    openWindowSpy.mockClear()
    clickCtrlBadge()
    expectCtrlOpen(defaultKey)
    expect(resolveSpy).toHaveBeenCalledTimes(callsBeforeControlled)

    const ctrlWin = (
      extra: Partial<Extract<InlineChatFloatingWindowState, { mode: 'thread' }>> = {}
    ) =>
      makeFloatingWindow({
        worktree: 'id:wt-hook',
        worktreeId: 'wt-hook',
        fileId: 'file-hook',
        viewTarget: { kind: 'working-tree', headSha: HEAD_SHA },
        anchorId: 'a-ctrl',
        anchorSnapshot: explicitAnchor,
        ...extra
      })
    const activeAttr = () => ctrlBadge()?.dataset.inlineChatActive
    await setStore({ inlineChatFloatingWindow: ctrlWin() })
    expect(activeAttr()).toBe('true')

    await setStore({
      inlineChatFloatingWindow: ctrlWin({ worktreeId: 'wt-other', worktree: 'id:wt-other' })
    })
    expect(activeAttr()).toBeUndefined()

    // Workspace-scoped controlled mode fails closed on ambiguous cross-host SSH twin and blocked views.
    const twinRemote = makeWorktree({
      id: 'wt-hook',
      path: '/remote/wt-hook',
      repoId: 'repo-1',
      hostId: 'ssh:prod'
    })
    await setStore({
      worktreesByRepo: { 'repo-1': [wt, twinRemote] },
      inlineChatCapabilitiesByHost: {
        [LOCAL_EXECUTION_HOST_ID]: { supported: true },
        'ssh:prod': { supported: true }
      },
      inlineChatFloatingWindow: ctrlWin({ hostId: 'ssh:prod' })
    })
    hook.rerender({
      editor: fake.editor,
      relativePath: 'src/demo.ts',
      worktreeId: 'wt-hook',
      anchors: [explicitAnchor]
    })
    expect(activeAttr()).toBeUndefined()

    await setStore({
      worktreesByRepo: { 'repo-1': [wt] },
      openFiles: [{ ...openFile, isUntitled: true }],
      inlineChatFloatingWindow: ctrlWin({ hostId: LOCAL_EXECUTION_HOST_ID })
    })
    hook.rerender({ ...baseProps, runtimeEnvironmentId: null, anchors: [explicitAnchor] })
    expect(activeAttr()).toBeUndefined()

    // Workspace-less controlled mode still matches via readControlledMonacoActiveAnchorId.
    hook.rerender({ editor: fake.editor, relativePath: 'src/demo.ts', anchors: [explicitAnchor] })
    expect(activeAttr()).toBe('true')

    hook.unmount()
    fake.cleanupDom()
  })
})
