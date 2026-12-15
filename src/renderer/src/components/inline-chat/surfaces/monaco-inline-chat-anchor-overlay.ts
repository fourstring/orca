import type { editor as monacoEditor, IDisposable, IRange } from 'monaco-editor'
// Why: a value import of 'monaco-editor' here would evaluate Monaco ahead of its NLS pack;
// the enum module carries no localized labels.
import { EditorOption } from 'monaco-editor/esm/vs/editor/common/standalone/standaloneEnums.js'
import type { ResolvedInlineAnchor } from '../../../../../shared/inline-chat/inline-chat-types'
import { getInlineChatCopy } from '@/i18n/inline-chat-copy'
import { translate } from '@/i18n/i18n'
import type { InlineChatAnchorRect } from '@/store/slices/inline-chat/inline-chat-store-types'
import {
  buildMonacoInlineChatDecorations,
  collectVisibleInlineChatLineBadges,
  computeInlineChatGlyphBadgeGeometry,
  FALLBACK_MONACO_LINE_HEIGHT_PX,
  readReviewPlusBounds,
  type MonacoInlineChatAnchorModel,
  type MonacoInlineChatGlyphBadgeGeometry,
  type MonacoInlineChatLineBadge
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

function listTouchesReviewPlus(nodes: NodeList): boolean {
  return Array.from(nodes).some(
    (node) =>
      node instanceof HTMLElement &&
      (node.classList.contains('orca-diff-comment-add-btn') ||
        node.querySelector('.orca-diff-comment-add-btn') !== null)
  )
}

function createGlyphBadgeButton(
  badge: MonacoInlineChatLineBadge,
  geom: MonacoInlineChatGlyphBadgeGeometry,
  onBadgeClick: (payload: MonacoInlineChatBadgeClickPayload) => void
): HTMLButtonElement {
  const copy = getInlineChatCopy(translate)
  const pendingText = badge.pendingState
    ? ` (${badge.pendingState === 'waiting-approval' ? copy.state.waitingApproval : copy.state.working})`
    : ''
  const label = `${copy.drawerTitle}: ${copy.threadCount(badge.threadCount)}${pendingText}`
  const button = document.createElement('button')
  button.type = 'button'
  button.className = `orca-inline-chat-glyph-badge${badge.isActive ? ' orca-inline-chat-glyph-badge-active' : ''}`
  button.style.cssText = `left:${geom.left}px;top:${geom.top}px;width:${geom.width}px;height:${geom.height}px;`
  Object.assign(button.dataset, {
    inlineChatGlyphBadge: 'true',
    inlineChatLine: String(badge.lineNumber),
    inlineChatThreadCount: String(badge.threadCount),
    inlineChatAnchorIds: badge.anchors.map((a) => a.anchorId).join(','),
    ...(badge.pendingState ? { inlineChatPending: badge.pendingState } : {}),
    ...(badge.isActive ? { inlineChatActive: 'true' } : {})
  })
  button.title = label
  button.setAttribute('aria-label', label)
  button.textContent = badge.threadCount > 99 ? '99+' : String(badge.threadCount)
  if (badge.pendingState) {
    const dot = document.createElement('span')
    dot.className = 'orca-inline-chat-glyph-badge-dot'
    dot.setAttribute('aria-hidden', 'true')
    button.appendChild(dot)
  }
  button.addEventListener('pointerdown', stopBadgeEvent)
  button.addEventListener('mousedown', stopBadgeEvent)
  button.addEventListener('click', (event) => {
    stopBadgeEvent(event)
    const { top, left, width, height } = button.getBoundingClientRect()
    onBadgeClick({
      lineNumber: badge.lineNumber,
      anchors: badge.anchors,
      anchorRect: { top, left, width, height }
    })
  })
  return button
}

export function installMonacoInlineChatAnchorOverlay(args: {
  readonly editor: MonacoInlineChatAnchorEditor
  readonly onBadgeClick: (payload: MonacoInlineChatBadgeClickPayload) => void
}): MonacoInlineChatOverlayHandle {
  const { editor, onBadgeClick } = args
  const decorations = editor.createDecorationsCollection()
  let layer: HTMLDivElement | null = null
  let observer: MutationObserver | null = null
  let observedDomNode: HTMLElement | null = null
  let state: MonacoInlineChatOverlayState = { enabled: false, anchors: [], activeAnchorId: null }
  let restoreGlyphMargin: boolean | null = null
  let disposed = false
  let editorDisposed = false
  let activeDecorations = false
  let updatingGlyph = false

  const setGlyphMargin = (glyphMargin: boolean): void => {
    updatingGlyph = true
    try {
      editor.updateOptions({ glyphMargin })
    } finally {
      updatingGlyph = false
    }
  }

  const syncGlyphMargin = (shouldEnable: boolean): void => {
    if (editorDisposed) {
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
    if (!layer) {
      layer = document.createElement('div')
      layer.className = 'orca-inline-chat-glyph-layer'
    }
    if (layer.parentNode !== domNode) {
      domNode.appendChild(layer)
    }
    if (observedDomNode !== domNode && typeof MutationObserver !== 'undefined') {
      observer?.disconnect()
      observedDomNode = domNode
      observer = new MutationObserver((records) => {
        if (
          records.some(
            (r) => listTouchesReviewPlus(r.addedNodes) || listTouchesReviewPlus(r.removedNodes)
          )
        ) {
          syncAll()
        }
      })
      observer.observe(domNode, { childList: true })
    }
    return { domNode, layerEl: layer }
  }

  const renderBadges = (): void => {
    const model = editor.getModel()
    if (disposed || editorDisposed || !state.enabled || !model || state.anchors.length === 0) {
      layer?.replaceChildren()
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
    const fragment = document.createDocumentFragment()
    if (visibleBadges.length > 0) {
      const { glyphMarginLeft, glyphMarginWidth, height: viewportHeight } = editor.getLayoutInfo()
      const scrollTop = editor.getScrollTop()
      const lineHeight = readLineHeight(editor)
      const reviewPlusBounds = readReviewPlusBounds(mounted.domNode)
      for (const badge of visibleBadges) {
        const geom = computeInlineChatGlyphBadgeGeometry({
          glyphMarginLeft,
          glyphMarginWidth,
          lineTop: editor.getTopForLineNumber(badge.lineNumber) - scrollTop,
          lineHeight,
          viewportHeight,
          reviewPlusBounds
        })
        if (geom) {
          fragment.appendChild(createGlyphBadgeButton(badge, geom, onBadgeClick))
        }
      }
    }
    mounted.layerEl.replaceChildren(fragment)
  }

  const syncAll = (): void => {
    if (disposed || editorDisposed) {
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
    activeDecorations = nextDecorations.length > 0
    if (!activeDecorations) {
      decorations.clear()
      layer?.replaceChildren()
      syncGlyphMargin(false)
      return
    }
    syncGlyphMargin(true)
    decorations.set(nextDecorations)
    renderBadges()
  }

  const dispose = (): void => {
    if (disposed) {
      return
    }
    disposed = true
    activeDecorations = false
    disposables.forEach((d) => d.dispose())
    observer?.disconnect()
    observer = null
    observedDomNode = null
    if (!editorDisposed) {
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
    editor.onDidChangeConfiguration(() => {
      if (updatingGlyph || disposed || editorDisposed) {
        return
      }
      if (activeDecorations && !editor.getOption(EditorOption.glyphMargin)) {
        restoreGlyphMargin = false
        setGlyphMargin(true)
      }
      syncAll()
    }),
    editor.onDidDispose(() => {
      editorDisposed = true
      dispose()
    })
  ]
  if (typeof editor.onDidChangeHiddenAreas === 'function') {
    disposables.push(editor.onDidChangeHiddenAreas(renderBadges))
  }

  return {
    update: (next) => {
      state = next
      syncAll()
    },
    syncViewport: renderBadges,
    dispose
  }
}
