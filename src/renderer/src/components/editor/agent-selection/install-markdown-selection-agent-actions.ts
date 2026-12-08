import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import type { Editor as TipTapEditor } from '@tiptap/react'
import { useAppStore } from '@/store/index'
import { addViewportSizeChangeListener } from '@/lib/window-activity/viewport-size-change-listener'
import { isSelectionChangeFromCopyClamp } from '../../../../../shared/native-chat/input/quotes/native-chat-quote-selection'
import './editor-selection-agent-portal-host'
import {
  clearFloatingSelectionOffer,
  setFloatingSelectionOffer
} from './editor-selection-agent-menu-state'
import {
  DOUBLE_CLICK_SETTLE_MS,
  installAncestorScrollDismissListener,
  matchSelectionAgentShortcut,
  openMenuForCapturedSelection,
  readDomMarkdownPreviewSelection,
  readRichMarkdownEditorSelection,
  resolveEnclosingDialogContainer,
  resolveRichMarkdownRelativePath,
  type CapturedEditorSelection
} from './editor-surface-selection-readers'

let nextMarkdownOwnerSequence = 0

function createDomSelectionOfferController(args: {
  surface: 'markdown-preview' | 'rich-markdown'
  root: HTMLElement
  readCurrent: (point: { x: number; y: number } | null) => CapturedEditorSelection | null
  getWorktreeId: () => string | null
}) {
  nextMarkdownOwnerSequence += 1
  const ownerId = `${args.surface}:${nextMarkdownOwnerSequence}`
  let selectionChanged = false
  let pointerDownInRoot = false
  let timer: number | null = null

  const dismiss = (): void => {
    if (timer !== null) {
      window.clearTimeout(timer)
      timer = null
    }
    clearFloatingSelectionOffer(ownerId)
  }

  const offer = (point: { x: number; y: number } | null, delay = 0): void => {
    if (!selectionChanged || pointerDownInRoot) {
      return
    }
    selectionChanged = false
    if (timer !== null) {
      window.clearTimeout(timer)
    }
    timer = window.setTimeout(() => {
      timer = null
      const captured = args.readCurrent(point)
      if (!captured) {
        clearFloatingSelectionOffer(ownerId)
        return
      }
      setFloatingSelectionOffer({
        ownerId,
        rect: captured.rect,
        preferredSide: captured.preferredSide,
        contextElement: args.root,
        portalContainer: resolveEnclosingDialogContainer(args.root),
        selection: captured.payload,
        sourceWorktreeId: args.getWorktreeId()
      })
    }, delay)
  }

  return {
    ownerId,
    dismiss,
    offer,
    markSelectionChanged: (changed: boolean) => {
      selectionChanged = changed
    },
    onPointerDown: () => {
      pointerDownInRoot = true
      dismiss()
    },
    onWindowMouseUp: (event: MouseEvent) => {
      const wasInRoot = pointerDownInRoot
      pointerDownInRoot = false
      if (wasInRoot && event.button === 0) {
        offer(
          { x: event.clientX, y: event.clientY },
          event.detail === 2 ? DOUBLE_CLICK_SETTLE_MS : 0
        )
      }
    },
    onKeyUp: () => offer(null)
  }
}

export function useMarkdownPreviewSelectionAgentActions(options: {
  rootRef: RefObject<HTMLElement | null>
  content: string
  relativePath: string | null
  worktreeId: string | null
}): void {
  const { rootRef, relativePath } = options
  const latestRef = useRef(options)
  useLayoutEffect(() => {
    latestRef.current = options
  })

  const enabled = relativePath !== null
  useEffect(() => {
    const root = rootRef.current
    if (!enabled || !root) {
      return undefined
    }
    const readCurrent = (
      point?: { x: number; y: number } | null
    ): CapturedEditorSelection | null => {
      const { content, relativePath: relPath, worktreeId } = latestRef.current
      return relPath
        ? readDomMarkdownPreviewSelection({
            root,
            content,
            relativePath: relPath,
            worktreeId,
            pointerPoint: point
          })
        : null
    }
    const ctl = createDomSelectionOfferController({
      surface: 'markdown-preview',
      root,
      readCurrent,
      getWorktreeId: () => latestRef.current.worktreeId
    })

    const onSelectionChange = (event: Event): void => {
      if (isSelectionChangeFromCopyClamp(document, event)) {
        ctl.markSelectionChanged(false)
        return
      }
      if (!readCurrent(null)) {
        ctl.markSelectionChanged(false)
        clearFloatingSelectionOffer(ctl.ownerId)
        return
      }
      ctl.markSelectionChanged(true)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      const targetInside = event.target instanceof Node && root.contains(event.target)
      const focusInside = document.activeElement !== null && root.contains(document.activeElement)
      if (!targetInside && !focusInside) {
        return
      }
      const mode = matchSelectionAgentShortcut(event)
      const captured = mode && !event.repeat ? readCurrent(null) : null
      if (!mode || !captured) {
        return
      }
      ctl.dismiss()
      openMenuForCapturedSelection(
        captured,
        mode,
        latestRef.current.worktreeId,
        resolveEnclosingDialogContainer(root)
      )
      event.preventDefault()
      event.stopPropagation()
    }

    document.addEventListener('selectionchange', onSelectionChange)
    root.addEventListener('pointerdown', ctl.onPointerDown, true)
    root.addEventListener('keyup', ctl.onKeyUp, true)
    root.addEventListener('keydown', onKeyDown, true)
    root.addEventListener('scroll', ctl.dismiss, true)
    window.addEventListener('mouseup', ctl.onWindowMouseUp)
    window.addEventListener('blur', ctl.dismiss)
    const removeAncestorScrollListener = installAncestorScrollDismissListener(root, ctl.dismiss)
    const removeResizeListener = addViewportSizeChangeListener(ctl.dismiss)
    return () => {
      ctl.dismiss()
      document.removeEventListener('selectionchange', onSelectionChange)
      root.removeEventListener('pointerdown', ctl.onPointerDown, true)
      root.removeEventListener('keyup', ctl.onKeyUp, true)
      root.removeEventListener('keydown', onKeyDown, true)
      root.removeEventListener('scroll', ctl.dismiss, true)
      window.removeEventListener('mouseup', ctl.onWindowMouseUp)
      window.removeEventListener('blur', ctl.dismiss)
      removeAncestorScrollListener()
      removeResizeListener()
    }
  }, [enabled, rootRef])
}

export type RichMarkdownAgentSelectionOptions = {
  readonly filePath: string
  readonly worktreeId: string
  readonly markdownAnnotationFilePath?: string
  readonly review: { readonly markdownSourceLineOffsetRef: { readonly current: number } }
}

export function useRichMarkdownAgentSelection(
  editor: TipTapEditor | null,
  rootElement: HTMLDivElement | null,
  options: RichMarkdownAgentSelectionOptions
): void {
  const latestRef = useRef(options)
  useLayoutEffect(() => {
    latestRef.current = options
  })

  useEffect(() => {
    if (!editor || !rootElement) {
      return undefined
    }
    const readCurrent = (
      point?: { x: number; y: number } | null
    ): CapturedEditorSelection | null => {
      const current = latestRef.current
      const worktreeRoot =
        useAppStore.getState().getKnownWorktreeById(current.worktreeId)?.path ?? null
      return readRichMarkdownEditorSelection({
        editor,
        root: rootElement,
        relativePath: resolveRichMarkdownRelativePath({
          filePath: current.filePath,
          worktreeRoot,
          markdownAnnotationFilePath: current.markdownAnnotationFilePath
        }),
        sourceLineOffset: current.review.markdownSourceLineOffsetRef.current,
        worktreeId: current.worktreeId,
        pointerPoint: point
      })
    }
    const ctl = createDomSelectionOfferController({
      surface: 'rich-markdown',
      root: rootElement,
      readCurrent,
      getWorktreeId: () => latestRef.current.worktreeId
    })

    const onSelectionUpdate = (): void => {
      if (editor.state.selection.empty) {
        ctl.markSelectionChanged(false)
        ctl.dismiss()
        return
      }
      ctl.markSelectionChanged(true)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      const mode = matchSelectionAgentShortcut(event)
      const captured = mode && !event.repeat ? readCurrent(null) : null
      if (!mode || !captured) {
        return
      }
      ctl.dismiss()
      openMenuForCapturedSelection(
        captured,
        mode,
        latestRef.current.worktreeId,
        resolveEnclosingDialogContainer(rootElement)
      )
      event.preventDefault()
      event.stopPropagation()
    }

    editor.on('selectionUpdate', onSelectionUpdate)
    editor.on('blur', ctl.dismiss)
    rootElement.addEventListener('pointerdown', ctl.onPointerDown, true)
    rootElement.addEventListener('keyup', ctl.onKeyUp, true)
    rootElement.addEventListener('keydown', onKeyDown, true)
    rootElement.addEventListener('scroll', ctl.dismiss, true)
    window.addEventListener('mouseup', ctl.onWindowMouseUp)
    window.addEventListener('blur', ctl.dismiss)
    const removeAncestorScrollListener = installAncestorScrollDismissListener(
      rootElement,
      ctl.dismiss
    )
    const removeResizeListener = addViewportSizeChangeListener(ctl.dismiss)
    return () => {
      ctl.dismiss()
      editor.off('selectionUpdate', onSelectionUpdate)
      editor.off('blur', ctl.dismiss)
      rootElement.removeEventListener('pointerdown', ctl.onPointerDown, true)
      rootElement.removeEventListener('keyup', ctl.onKeyUp, true)
      rootElement.removeEventListener('keydown', onKeyDown, true)
      rootElement.removeEventListener('scroll', ctl.dismiss, true)
      window.removeEventListener('mouseup', ctl.onWindowMouseUp)
      window.removeEventListener('blur', ctl.dismiss)
      removeAncestorScrollListener()
      removeResizeListener()
    }
  }, [editor, rootElement])
}
