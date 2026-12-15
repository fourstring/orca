import type { editor as monacoEditor, IDisposable, IRange } from 'monaco-editor'
// Why: a value import of 'monaco-editor' here would evaluate Monaco ahead of its NLS pack;
// the enum module carries no localized labels.
import { EditorOption } from 'monaco-editor/esm/vs/editor/common/standalone/standaloneEnums.js'
import type { ResolvedInlineAnchor } from '../../../../../shared/inline-chat/inline-chat-types'
import type { InlineChatAnchorRect } from '@/store/slices/inline-chat/inline-chat-store-types'
import {
  buildMonacoInlineChatDecorations,
  collectVisibleInlineChatLineBadges,
  computeInlineChatGlyphBadgeGeometry,
  FALLBACK_MONACO_LINE_HEIGHT_PX,
  readReviewPlusBounds,
  recordsTouchReviewPlus,
  syncGlyphBadgeEntry,
  type MonacoInlineChatAnchorModel,
  type MonacoInlineChatLineBadge,
  type MountedGlyphBadgeEntry
} from './monaco-inline-chat-anchor-geometry'

type EditorEvent = (listener: () => void) => IDisposable
export type MonacoInlineChatAnchorEditor = {
  createDecorationsCollection(
    decorations?: monacoEditor.IModelDeltaDecoration[]
  ): Pick<monacoEditor.IEditorDecorationsCollection, 'set' | 'clear'>
  getDomNode(): HTMLElement | null
  getLayoutInfo(): Pick<
    monacoEditor.EditorLayoutInfo,
    'glyphMarginLeft' | 'glyphMarginWidth' | 'height'
  >
  getModel(): MonacoInlineChatAnchorModel | null
  getOption(id: monacoEditor.EditorOption): unknown
  getScrollTop(): number
  getTopForLineNumber(lineNumber: number): number
  getVisibleRanges(): readonly IRange[]
  updateOptions(newOptions: Pick<monacoEditor.IEditorOptions, 'glyphMargin'>): void
  onDidChangeConfiguration: EditorEvent
  onDidChangeModel: EditorEvent
  onDidChangeModelContent: EditorEvent
  onDidDispose: EditorEvent
  onDidLayoutChange: EditorEvent
  onDidScrollChange: EditorEvent
  readonly onDidChangeHiddenAreas?: EditorEvent
}
export type MonacoInlineChatBadgeClickPayload = {
  readonly lineNumber: number
  readonly anchors: readonly ResolvedInlineAnchor[]
  readonly anchorRect: InlineChatAnchorRect
}
export type MonacoInlineChatOverlayState = {
  readonly enabled: boolean
  readonly anchors: readonly ResolvedInlineAnchor[]
  readonly activeAnchorId: string | null
}
export type MonacoInlineChatOverlayHandle = {
  readonly update: (next: MonacoInlineChatOverlayState) => void
  readonly syncViewport: () => void
  readonly dispose: () => void
}

function readLineHeight(editor: Pick<MonacoInlineChatAnchorEditor, 'getOption'>): number {
  const value = editor.getOption(EditorOption.lineHeight)
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : FALLBACK_MONACO_LINE_HEIGHT_PX
}

function stopBadgeEvent(event: Event): void {
  event.preventDefault()
  event.stopPropagation()
}

function createGlyphBadgeEntry(
  badge: MonacoInlineChatLineBadge,
  onBadgeClick: (payload: MonacoInlineChatBadgeClickPayload) => void
): MountedGlyphBadgeEntry {
  const button = document.createElement('button')
  button.type = 'button'
  const textNode = document.createTextNode('')
  button.appendChild(textNode)
  const entry: MountedGlyphBadgeEntry = { button, textNode, dot: null, badge, contentKey: '' }
  button.addEventListener('pointerdown', (event) => {
    if (!(event instanceof MouseEvent) || event.button === 0) {
      button.focus({ preventScroll: true })
    }
    stopBadgeEvent(event)
  })
  button.addEventListener('mousedown', stopBadgeEvent)
  button.addEventListener('click', (event) => {
    if (document.activeElement !== button) {
      button.focus({ preventScroll: true })
    }
    stopBadgeEvent(event)
    const { top, left, width, height } = button.getBoundingClientRect()
    onBadgeClick({
      lineNumber: entry.badge.lineNumber,
      anchors: entry.badge.anchors,
      anchorRect: { top, left, width, height }
    })
  })
  return entry
}

function insertBadgeInLineOrder(
  layerEl: HTMLDivElement,
  button: HTMLButtonElement,
  lineNumber: number
): void {
  const before = Array.from(layerEl.children).find(
    (child) =>
      child instanceof HTMLElement && Number(child.dataset.inlineChatLine ?? '0') > lineNumber
  )
  layerEl.insertBefore(button, before ?? null)
}

export function installMonacoInlineChatAnchorOverlay(args: {
  readonly editor: MonacoInlineChatAnchorEditor
  readonly onBadgeClick: (payload: MonacoInlineChatBadgeClickPayload) => void
}): MonacoInlineChatOverlayHandle {
  const { editor, onBadgeClick } = args
  const decorations = editor.createDecorationsCollection()
  const mountedBadges = new Map<number, MountedGlyphBadgeEntry>()
  let layer: HTMLDivElement | null = null
  let observer: MutationObserver | null = null
  let observedDomNode: HTMLElement | null = null
  let state: MonacoInlineChatOverlayState = { enabled: false, anchors: [], activeAnchorId: null }
  let restoreGlyphMargin: boolean | null = null
  const flags = { disposed: false, editorDisposed: false, active: false, updatingGlyph: false }
  const isDead = (): boolean => flags.disposed || flags.editorDisposed

  const clearBadges = (): void => {
    mountedBadges.forEach((entry) => entry.button.remove())
    mountedBadges.clear()
  }

  const setGlyphMargin = (glyphMargin: boolean): void => {
    flags.updatingGlyph = true
    try {
      editor.updateOptions({ glyphMargin })
    } finally {
      flags.updatingGlyph = false
    }
  }

  const syncGlyphMargin = (shouldEnable: boolean): void => {
    if (flags.editorDisposed) {
      return
    }
    if (!shouldEnable) {
      if (restoreGlyphMargin !== null) {
        const next = restoreGlyphMargin
        restoreGlyphMargin = null
        setGlyphMargin(next)
      }
      return
    }
    if (!editor.getOption(EditorOption.glyphMargin)) {
      restoreGlyphMargin ??= false
      setGlyphMargin(true)
    }
  }

  const ensureLayer = (): { domNode: HTMLElement; layerEl: HTMLDivElement } | null => {
    const domNode = editor.getDomNode()
    if (!domNode) {
      return null
    }
    layer ??= Object.assign(document.createElement('div'), {
      className: 'orca-inline-chat-glyph-layer'
    })
    if (layer.parentNode !== domNode) {
      domNode.appendChild(layer)
    }
    if (observedDomNode !== domNode && typeof MutationObserver !== 'undefined') {
      observer?.disconnect()
      observedDomNode = domNode
      observer = new MutationObserver((records) => {
        if (recordsTouchReviewPlus(records)) {
          syncAll()
        }
      })
      observer.observe(domNode, { childList: true })
    }
    return { domNode, layerEl: layer }
  }

  const renderBadges = (): void => {
    const model = editor.getModel()
    if (isDead() || !state.enabled || !model || state.anchors.length === 0) {
      clearBadges()
      return
    }
    const mounted = ensureLayer()
    if (!mounted) {
      return
    }
    const visibleBadges = collectVisibleInlineChatLineBadges({
      model,
      visibleRanges: editor.getVisibleRanges(),
      anchors: state.anchors,
      activeAnchorId: state.activeAnchorId
    })
    const nextVisibleLines = new Set<number>()
    if (visibleBadges.length > 0) {
      const { glyphMarginLeft, glyphMarginWidth, height: viewportHeight } = editor.getLayoutInfo()
      const lineHeight = readLineHeight(editor)
      const reviewPlusBounds = readReviewPlusBounds(mounted.domNode)
      const scrollTop = editor.getScrollTop()
      for (const badge of visibleBadges) {
        const geom = computeInlineChatGlyphBadgeGeometry({
          glyphMarginLeft,
          glyphMarginWidth,
          lineTop: editor.getTopForLineNumber(badge.lineNumber) - scrollTop,
          lineHeight,
          viewportHeight,
          reviewPlusBounds
        })
        if (!geom) {
          continue
        }
        nextVisibleLines.add(badge.lineNumber)
        let entry = mountedBadges.get(badge.lineNumber)
        if (!entry) {
          entry = createGlyphBadgeEntry(badge, onBadgeClick)
          mountedBadges.set(badge.lineNumber, entry)
        }
        syncGlyphBadgeEntry(entry, badge, geom)
        if (entry.button.parentNode !== mounted.layerEl) {
          insertBadgeInLineOrder(mounted.layerEl, entry.button, badge.lineNumber)
        }
      }
    }
    mountedBadges.forEach((entry, lineNumber) => {
      if (!nextVisibleLines.has(lineNumber)) {
        entry.button.remove()
        mountedBadges.delete(lineNumber)
      }
    })
  }

  const syncAll = (): void => {
    if (isDead()) {
      return
    }
    const model = editor.getModel()
    const domNode = editor.getDomNode()
    const nextDecorations =
      state.enabled && model && state.anchors.length > 0
        ? buildMonacoInlineChatDecorations({
            model,
            anchors: state.anchors,
            activeAnchorId: state.activeAnchorId,
            reviewPlusBounds: domNode ? readReviewPlusBounds(domNode) : null,
            lineHeight: readLineHeight(editor)
          })
        : []
    flags.active = nextDecorations.length > 0
    if (!flags.active) {
      decorations.clear()
      clearBadges()
      syncGlyphMargin(false)
      return
    }
    syncGlyphMargin(true)
    decorations.set(nextDecorations)
    renderBadges()
  }

  const dispose = (): void => {
    if (flags.disposed) {
      return
    }
    flags.disposed = true
    flags.active = false
    disposables.forEach((d) => d.dispose())
    observer?.disconnect()
    observer = observedDomNode = null
    clearBadges()
    if (!flags.editorDisposed) {
      decorations.clear()
      syncGlyphMargin(false)
    }
    layer?.remove()
    layer = null
  }

  const disposables: IDisposable[] = [
    editor.onDidScrollChange(renderBadges),
    editor.onDidLayoutChange(renderBadges),
    editor.onDidChangeModel(syncAll),
    editor.onDidChangeModelContent(syncAll),
    ...(editor.onDidChangeHiddenAreas ? [editor.onDidChangeHiddenAreas(renderBadges)] : []),
    editor.onDidChangeConfiguration(() => {
      if (flags.updatingGlyph || isDead()) {
        return
      }
      if (flags.active && !editor.getOption(EditorOption.glyphMargin)) {
        restoreGlyphMargin = false
        setGlyphMargin(true)
      }
      syncAll()
    }),
    editor.onDidDispose(() => {
      flags.editorDisposed = true
      dispose()
    })
  ]

  return {
    update: (next) => {
      state = next
      syncAll()
    },
    syncViewport: renderBadges,
    dispose
  }
}
