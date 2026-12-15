// @vitest-environment happy-dom
import { describe, expect, it, vi } from 'vitest'
import type { editor as monacoEditor, IDisposable, IRange } from 'monaco-editor'
import { EditorOption } from 'monaco-editor/esm/vs/editor/common/standalone/standaloneEnums.js'
import { LOCAL_EXECUTION_HOST_ID } from '../../../../../shared/execution-host/execution-host'
import type {
  InlineChatThreadLiveState,
  ResolvedInlineAnchor,
  ResolvedInlineChatThread
} from '../../../../../shared/inline-chat/inline-chat-types'
import type { InlineChatFloatingWindowState } from '@/store/slices/inline-chat/inline-chat-store-types'
import {
  buildMonacoInlineChatDecorations,
  clampInlineChatAnchorRangeToModel,
  computeInlineChatGlyphBadgeGeometry,
  pickMonacoLineAnchorTarget,
  type MonacoInlineChatAnchorModel
} from './monaco-inline-chat-anchor-geometry'
import {
  installMonacoInlineChatAnchorOverlay,
  type MonacoInlineChatAnchorEditor,
  type MonacoInlineChatBadgeClickPayload
} from './monaco-inline-chat-anchor-overlay'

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
  const {
    anchorId,
    startLine,
    startCol = 1,
    endLine = startLine,
    endCol = startCol + 5,
    unanchored = false
  } = args
  const threads =
    args.threads ??
    (args.liveStates ?? ['idle']).map((liveState, index) =>
      makeThread(anchorId, `${anchorId}-t${index + 1}`, {
        liveState,
        createdAt: BASE_TIME + index,
        updatedAt: BASE_TIME + index
      })
    )
  return {
    anchorId,
    anchorKind: 'commit',
    uncommittedSource: null,
    originCommitSha: 'abc1234',
    originCommitSubject: 'Commit',
    originCommitTimestamp: BASE_TIME,
    baseCommitSha: null,
    anchorFilePath: 'src/demo.ts',
    originalRange: {
      startLine,
      startCol,
      endLine,
      endCol
    },
    selectedRawText: 'const x = 1',
    selectedVisibleText: null,
    visibleTextOccurrence: null,
    mdBlockStartLine: null,
    mdBlockEndLine: null,
    isFromHistoricalCommit: false,
    isAncestorCommit: true,
    resolution: unanchored
      ? { kind: 'unanchored', reason: 'modified-in-working-tree' }
      : {
          kind: 'anchored',
          currentStartLine: startLine,
          currentStartCol: startCol,
          currentEndLine: endLine,
          currentEndCol: endCol
        },
    threads
  }
}

type FakeModel = MonacoInlineChatAnchorModel & {
  setLines: (nextLines: string[]) => void
}

function createFakeModel(lines: string[]): FakeModel {
  let current = [...lines]
  return {
    getLineCount: () => current.length,
    getLineMaxColumn: (lineNumber: number) => (current[lineNumber - 1]?.length ?? 0) + 1,
    setLines: (nextLines: string[]) => {
      current = [...nextLines]
    }
  }
}

function createEmitter<T = void>(): {
  readonly subscribe: (listener: (arg: T) => void) => IDisposable
  readonly fire: (arg: T) => void
  readonly count: () => number
} {
  const listeners = new Set<(arg: T) => void>()
  return {
    subscribe: (listener) => {
      listeners.add(listener)
      return {
        dispose: () => {
          listeners.delete(listener)
        }
      }
    },
    fire: (arg) => {
      for (const listener of Array.from(listeners)) {
        listener(arg)
      }
    },
    count: () => listeners.size
  }
}

function createFakeMonacoEditor(opts?: {
  readonly lines?: string[]
  readonly glyphMargin?: boolean
  readonly lineHeight?: number
  readonly viewportHeight?: number
  readonly visibleRanges?: IRange[]
  readonly autoExpandLanes?: boolean
}) {
  const domNode = document.createElement('div')
  document.body.appendChild(domNode)
  let model: FakeModel | null = createFakeModel(
    opts?.lines ?? Array.from({ length: 30 }, (_, i) => `const line${i + 1} = ${i + 1}`)
  )
  let glyphMargin = opts?.glyphMargin ?? false
  let lineHeight = opts?.lineHeight ?? 19
  const viewportHeight = opts?.viewportHeight ?? 400
  let scrollTop = 0
  let visibleRanges: IRange[] = opts?.visibleRanges ?? [
    { startLineNumber: 1, startColumn: 1, endLineNumber: 20, endColumn: 1 }
  ]
  const autoExpandLanes = opts?.autoExpandLanes ?? true
  let currentDecorations: monacoEditor.IModelDeltaDecoration[] = []
  let laneCount = 1
  const updateOptionsCalls: monacoEditor.IEditorOptions[] = []

  const scrollEmitter = createEmitter()
  const layoutEmitter = createEmitter()
  const modelEmitter = createEmitter()
  const contentEmitter = createEmitter()
  const configEmitter = createEmitter()
  const hiddenAreasEmitter = createEmitter()
  const disposeEmitter = createEmitter()

  const computeLaneCount = (decos: readonly monacoEditor.IModelDeltaDecoration[]): number => {
    const lanes = new Set<number>()
    for (const deco of decos) {
      const pos = deco.options.glyphMargin?.position
      if (typeof pos === 'number') {
        lanes.add(pos)
      }
    }
    return Math.max(1, lanes.size)
  }

  const editor: MonacoInlineChatAnchorEditor = {
    createDecorationsCollection: (initial) => {
      currentDecorations = initial ? [...initial] : []
      return {
        set: (next) => {
          const prevLanes = laneCount
          currentDecorations = [...next]
          if (autoExpandLanes) {
            laneCount = computeLaneCount(currentDecorations)
            if (laneCount !== prevLanes) {
              layoutEmitter.fire()
            }
          }
          return currentDecorations.map((_, idx) => `d-${idx}`)
        },
        clear: () => {
          const prevLanes = laneCount
          currentDecorations = []
          laneCount = 1
          if (autoExpandLanes && prevLanes !== laneCount) {
            layoutEmitter.fire()
          }
        }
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
        configEmitter.fire()
        layoutEmitter.fire()
      }
    },
    onDidChangeConfiguration: (listener) => configEmitter.subscribe(listener),
    onDidChangeModel: (listener) => modelEmitter.subscribe(listener),
    onDidChangeModelContent: (listener) => contentEmitter.subscribe(listener),
    onDidDispose: (listener) => disposeEmitter.subscribe(listener),
    onDidLayoutChange: (listener) => layoutEmitter.subscribe(listener),
    onDidScrollChange: (listener) => scrollEmitter.subscribe(listener),
    onDidChangeHiddenAreas: (listener) => hiddenAreasEmitter.subscribe(listener)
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
        configEmitter.fire()
        layoutEmitter.fire()
      }
    },
    setScrollTop: (next: number) => {
      scrollTop = next
      scrollEmitter.fire()
    },
    setVisibleRanges: (next: IRange[]) => {
      visibleRanges = next
      hiddenAreasEmitter.fire()
    },
    setModel: (next: FakeModel | null) => {
      model = next
      modelEmitter.fire()
    },
    editLines: (nextLines: string[]) => {
      model?.setLines(nextLines)
      contentEmitter.fire()
    },
    triggerLayout: () => layoutEmitter.fire(),
    disposeEditor: () => {
      disposeEmitter.fire()
      domNode.remove()
    },
    cleanupDom: () => domNode.remove()
  }
}

describe('Monaco inline-chat anchor geometry & overlay', () => {
  it('clamps stale/out-of-bounds ranges safely and applies active vs inactive highlight classes', () => {
    const model = createFakeModel(['abc', '', 'defgh'])
    expect(
      clampInlineChatAnchorRangeToModel(model, {
        kind: 'unanchored',
        reason: 'modified-in-working-tree'
      })
    ).toBeNull()
    expect(
      clampInlineChatAnchorRangeToModel(model, {
        kind: 'anchored',
        currentStartLine: -4,
        currentStartCol: Number.NaN,
        currentEndLine: 99,
        currentEndCol: 500
      })
    ).toEqual({ startLineNumber: 1, startColumn: 1, endLineNumber: 3, endColumn: 6 })
    // Collapsed single-line range expands to 1 character when non-empty, stays [1,1) on empty line.
    expect(
      clampInlineChatAnchorRangeToModel(model, {
        kind: 'anchored',
        currentStartLine: 1,
        currentStartCol: 4,
        currentEndLine: 1,
        currentEndCol: 2
      })
    ).toEqual({ startLineNumber: 1, startColumn: 3, endLineNumber: 1, endColumn: 4 })
    expect(
      clampInlineChatAnchorRangeToModel(model, {
        kind: 'anchored',
        currentStartLine: 2,
        currentStartCol: 5,
        currentEndLine: 2,
        currentEndCol: 5
      })
    ).toEqual({ startLineNumber: 2, startColumn: 1, endLineNumber: 2, endColumn: 1 })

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
      visibleRanges: [
        { startLineNumber: 1, startColumn: 1, endLineNumber: 3, endColumn: 1 },
        { startLineNumber: 15, startColumn: 1, endLineNumber: 18, endColumn: 1 }
      ]
    })
    const handle = installMonacoInlineChatAnchorOverlay({
      editor: fake.editor,
      onBadgeClick: vi.fn()
    })
    const anchors = [
      makeAnchor({ anchorId: 'a-top', startLine: 2 }),
      makeAnchor({ anchorId: 'a-hidden', startLine: 8 }),
      makeAnchor({ anchorId: 'a-bottom', startLine: 16 })
    ]
    handle.update({ enabled: true, anchors, activeAnchorId: null })

    const readLines = (): string[] =>
      Array.from(
        fake.domNode.querySelectorAll<HTMLButtonElement>('.orca-inline-chat-glyph-badge')
      ).map((b) => b.dataset.inlineChatLine ?? '')

    expect(readLines()).toEqual(['2', '16'])

    // Expanding the hidden region reveals line 8 immediately.
    fake.setVisibleRanges([{ startLineNumber: 1, startColumn: 1, endLineNumber: 18, endColumn: 1 }])
    expect(readLines()).toEqual(['2', '8', '16'])

    // Scrolling past line 2 hides it from viewport.
    fake.setScrollTop(100)
    expect(readLines()).toEqual(['8', '16'])

    // Shrinking model lines clamps line 16 down to line 5 and updates decorations + badges.
    fake.setScrollTop(0)
    fake.editLines(['1', '2', '3', '4', '5'])
    expect(readLines()).toEqual(['2', '5'])

    handle.dispose()
    fake.cleanupDom()
  })

  it('groups same-line anchors into one badge with summed thread count, 99+ cap, and pending-dot priority', () => {
    const fake = createFakeMonacoEditor()
    const handle = installMonacoInlineChatAnchorOverlay({
      editor: fake.editor,
      onBadgeClick: vi.fn()
    })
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
        makeAnchor({
          anchorId: 'a-working',
          startLine: 6,
          liveStates: ['working']
        }),
        makeAnchor({
          anchorId: 'a-idle',
          startLine: 8,
          liveStates: ['idle']
        }),
        makeAnchor({
          anchorId: 'a-many',
          startLine: 10,
          threads: manyThreads
        })
      ],
      activeAnchorId: 'a-right'
    })

    const badges = Array.from(
      fake.domNode.querySelectorAll<HTMLButtonElement>('.orca-inline-chat-glyph-badge')
    )
    expect(badges).toHaveLength(4)

    // Line 4 merges both anchors (2 + 1 = 3 threads), ordered by column, waiting-approval wins, active highlighted.
    expect(badges[0]?.dataset.inlineChatLine).toBe('4')
    expect(badges[0]?.textContent).toBe('3')
    expect(badges[0]?.dataset.inlineChatAnchorIds).toBe('a-left,a-right')
    expect(badges[0]?.dataset.inlineChatPending).toBe('waiting-approval')
    expect(badges[0]?.dataset.inlineChatActive).toBe('true')
    expect(badges[0]?.classList.contains('orca-inline-chat-glyph-badge-active')).toBe(true)
    expect(badges[0]?.querySelector('.orca-inline-chat-glyph-badge-dot')).not.toBeNull()

    // Line 6 shows working pending dot.
    expect(badges[1]?.dataset.inlineChatPending).toBe('working')
    expect(badges[1]?.querySelector('.orca-inline-chat-glyph-badge-dot')).not.toBeNull()

    // Line 8 idle has no pending dot.
    expect(badges[2]?.dataset.inlineChatPending).toBeUndefined()
    expect(badges[2]?.querySelector('.orca-inline-chat-glyph-badge-dot')).toBeNull()

    // Line 10 caps text display at 99+.
    expect(badges[3]?.textContent).toBe('99+')
    expect(badges[3]?.dataset.inlineChatThreadCount).toBe('100')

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

    const handle = installMonacoInlineChatAnchorOverlay({
      editor: fake.editor,
      onBadgeClick: vi.fn()
    })
    handle.update({
      enabled: true,
      anchors: [makeAnchor({ anchorId: 'a1', startLine: 3 })],
      activeAnchorId: null
    })

    // 19px lineHeight uses 2-lane spacers [1, 3] -> glyphMarginWidth = 38px; badge sits strictly right of [4, 22].
    const spacerLanes = fake
      .getDecorations()
      .map((d) => d.options.glyphMargin?.position)
      .filter((p): p is number => typeof p === 'number')
    expect(spacerLanes).toEqual([1, 3])
    const badge = fake.domNode.querySelector<HTMLButtonElement>('.orca-inline-chat-glyph-badge')
    expect(badge).not.toBeNull()
    const left = Number.parseFloat(badge?.style.left ?? '0')
    const width = Number.parseFloat(badge?.style.width ?? '0')
    expect(left).toBeGreaterThanOrEqual(22)
    expect(left + width).toBeLessThanOrEqual(38)

    // Compact 16px lineHeight requires 3-lane spacers [1, 2, 3] -> glyphMarginWidth = 48px.
    fake.setLineHeight(16)
    const compactSpacerLanes = fake
      .getDecorations()
      .map((d) => d.options.glyphMargin?.position)
      .filter((p): p is number => typeof p === 'number')
    expect(compactSpacerLanes).toEqual([1, 2, 3])
    const compactBadge = fake.domNode.querySelector<HTMLButtonElement>(
      '.orca-inline-chat-glyph-badge'
    )
    const compactLeft = Number.parseFloat(compactBadge?.style.left ?? '0')
    const compactWidth = Number.parseFloat(compactBadge?.style.width ?? '0')
    expect(compactLeft).toBeGreaterThanOrEqual(22)
    expect(compactLeft + compactWidth).toBeLessThanOrEqual(48)

    // Removing the review "+" button drops lane spacers via MutationObserver.
    plusButton.remove()
    await Promise.resolve()
    const afterRemoveLanes = fake
      .getDecorations()
      .map((d) => d.options.glyphMargin?.position)
      .filter((p): p is number => typeof p === 'number')
    expect(afterRemoveLanes).toEqual([])

    handle.dispose()
    fake.cleanupDom()
  })

  it('isolates pointerdown/mousedown events from editor drag handlers and picks the right target thread on click', () => {
    const fake = createFakeMonacoEditor()
    const clicks: MonacoInlineChatBadgeClickPayload[] = []
    const handle = installMonacoInlineChatAnchorOverlay({
      editor: fake.editor,
      onBadgeClick: (payload) => clicks.push(payload)
    })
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
    const openWindow: InlineChatFloatingWindowState = {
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
      threadId: 't-idle',
      sessionId: 'session-t-idle',
      anchorSnapshot: anchorA,
      anchorRect: null,
      historyOnly: false
    }
    expect(
      pickMonacoLineAnchorTarget([anchorA, anchorB], LOCAL_EXECUTION_HOST_ID, openWindow)?.thread
        .threadId
    ).toBe('t-idle')

    handle.dispose()
    fake.cleanupDom()
  })

  it('toggles glyphMargin on demand, defends against external clobbering, and restores prior value cleanly', () => {
    const fake = createFakeMonacoEditor({ glyphMargin: false })
    const handle = installMonacoInlineChatAnchorOverlay({
      editor: fake.editor,
      onBadgeClick: vi.fn()
    })

    // Disabled or unanchored items never force glyphMargin.
    handle.update({
      enabled: false,
      anchors: [makeAnchor({ anchorId: 'a1', startLine: 2 })],
      activeAnchorId: null
    })
    expect(fake.getGlyphMargin()).toBe(false)
    handle.update({
      enabled: true,
      anchors: [makeAnchor({ anchorId: 'a-unanchored', startLine: 2, unanchored: true })],
      activeAnchorId: null
    })
    expect(fake.getGlyphMargin()).toBe(false)
    expect(fake.getUpdateOptionsCalls()).toHaveLength(0)

    // Enabling with an anchored item turns glyphMargin on.
    handle.update({
      enabled: true,
      anchors: [makeAnchor({ anchorId: 'a1', startLine: 2 })],
      activeAnchorId: null
    })
    expect(fake.getGlyphMargin()).toBe(true)

    // External updateOptions({ glyphMargin: false }) while active is immediately reasserted to true.
    fake.editor.updateOptions({ glyphMargin: false })
    expect(fake.getGlyphMargin()).toBe(true)

    // Clearing anchors restores glyphMargin back to false and empties DOM badges.
    handle.update({ enabled: true, anchors: [], activeAnchorId: null })
    expect(fake.getGlyphMargin()).toBe(false)
    expect(fake.getDecorations()).toHaveLength(0)
    expect(fake.domNode.querySelectorAll('.orca-inline-chat-glyph-badge')).toHaveLength(0)

    // Re-enabling then disposing also restores glyphMargin to false and removes the layer.
    handle.update({
      enabled: true,
      anchors: [makeAnchor({ anchorId: 'a1', startLine: 2 })],
      activeAnchorId: null
    })
    expect(fake.getGlyphMargin()).toBe(true)
    handle.dispose()
    expect(fake.getGlyphMargin()).toBe(false)
    expect(fake.domNode.querySelector('.orca-inline-chat-glyph-layer')).toBeNull()
    fake.cleanupDom()

    // When editor already started with glyphMargin: true, clearing anchors leaves it true.
    const preEnabled = createFakeMonacoEditor({ glyphMargin: true })
    const preHandle = installMonacoInlineChatAnchorOverlay({
      editor: preEnabled.editor,
      onBadgeClick: vi.fn()
    })
    preHandle.update({
      enabled: true,
      anchors: [makeAnchor({ anchorId: 'a1', startLine: 2 })],
      activeAnchorId: null
    })
    preHandle.update({ enabled: true, anchors: [], activeAnchorId: null })
    expect(preEnabled.getGlyphMargin()).toBe(true)
    expect(preEnabled.getUpdateOptionsCalls()).toHaveLength(0)
    preHandle.dispose()
    preEnabled.cleanupDom()
  })
})
