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

let nextMarkdownOwnerSequence = 1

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
    const ownerId = `markdown-preview:${nextMarkdownOwnerSequence++}`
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
        const captured = readCurrent(point)
        if (!captured) {
          clearFloatingSelectionOffer(ownerId)
          return
        }
        setFloatingSelectionOffer({
          ownerId,
          rect: captured.rect,
          preferredSide: captured.preferredSide,
          contextElement: root,
          portalContainer: resolveEnclosingDialogContainer(root),
          selection: captured.payload,
          sourceWorktreeId: latestRef.current.worktreeId
        })
      }, delay)
    }

    const onSelectionChange = (event: Event): void => {
      if (isSelectionChangeFromCopyClamp(document, event)) {
        selectionChanged = false
        return
      }
      if (!readCurrent(null)) {
        selectionChanged = false
        clearFloatingSelectionOffer(ownerId)
        return
      }
      selectionChanged = true
    }
    const onPointerDown = (): void => {
      pointerDownInRoot = true
      dismiss()
    }
    const onWindowMouseUp = (event: MouseEvent): void => {
      const wasInRoot = pointerDownInRoot
      pointerDownInRoot = false
      if (wasInRoot && event.button === 0) {
        offer(
          { x: event.clientX, y: event.clientY },
          event.detail === 2 ? DOUBLE_CLICK_SETTLE_MS : 0
        )
      }
    }
    const onKeyUp = (): void => offer(null)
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
      dismiss()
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
    root.addEventListener('pointerdown', onPointerDown, true)
    root.addEventListener('keyup', onKeyUp, true)
    root.addEventListener('keydown', onKeyDown, true)
    root.addEventListener('scroll', dismiss, true)
    window.addEventListener('mouseup', onWindowMouseUp)
    window.addEventListener('blur', dismiss)
    const removeAncestorScrollListener = installAncestorScrollDismissListener(root, dismiss)
    const removeResizeListener = addViewportSizeChangeListener(dismiss)
    return () => {
      dismiss()
      document.removeEventListener('selectionchange', onSelectionChange)
      root.removeEventListener('pointerdown', onPointerDown, true)
      root.removeEventListener('keyup', onKeyUp, true)
      root.removeEventListener('keydown', onKeyDown, true)
      root.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('mouseup', onWindowMouseUp)
      window.removeEventListener('blur', dismiss)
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
    const ownerId = `rich-markdown:${nextMarkdownOwnerSequence++}`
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
        const captured = readCurrent(point)
        if (!captured) {
          clearFloatingSelectionOffer(ownerId)
          return
        }
        setFloatingSelectionOffer({
          ownerId,
          rect: captured.rect,
          preferredSide: captured.preferredSide,
          contextElement: rootElement,
          portalContainer: resolveEnclosingDialogContainer(rootElement),
          selection: captured.payload,
          sourceWorktreeId: latestRef.current.worktreeId
        })
      }, delay)
    }

    const onSelectionUpdate = (): void => {
      if (editor.state.selection.empty) {
        selectionChanged = false
        dismiss()
        return
      }
      selectionChanged = true
    }
    const onPointerDown = (): void => {
      pointerDownInRoot = true
      dismiss()
    }
    const onWindowMouseUp = (event: MouseEvent): void => {
      const wasInRoot = pointerDownInRoot
      pointerDownInRoot = false
      if (wasInRoot && event.button === 0) {
        offer(
          { x: event.clientX, y: event.clientY },
          event.detail === 2 ? DOUBLE_CLICK_SETTLE_MS : 0
        )
      }
    }
    const onKeyUp = (): void => offer(null)
    const onKeyDown = (event: KeyboardEvent): void => {
      const mode = matchSelectionAgentShortcut(event)
      const captured = mode && !event.repeat ? readCurrent(null) : null
      if (!mode || !captured) {
        return
      }
      dismiss()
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
    editor.on('blur', dismiss)
    rootElement.addEventListener('pointerdown', onPointerDown, true)
    rootElement.addEventListener('keyup', onKeyUp, true)
    rootElement.addEventListener('keydown', onKeyDown, true)
    rootElement.addEventListener('scroll', dismiss, true)
    window.addEventListener('mouseup', onWindowMouseUp)
    window.addEventListener('blur', dismiss)
    const removeAncestorScrollListener = installAncestorScrollDismissListener(rootElement, dismiss)
    const removeResizeListener = addViewportSizeChangeListener(dismiss)
    return () => {
      dismiss()
      editor.off('selectionUpdate', onSelectionUpdate)
      editor.off('blur', dismiss)
      rootElement.removeEventListener('pointerdown', onPointerDown, true)
      rootElement.removeEventListener('keyup', onKeyUp, true)
      rootElement.removeEventListener('keydown', onKeyDown, true)
      rootElement.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('mouseup', onWindowMouseUp)
      window.removeEventListener('blur', dismiss)
      removeAncestorScrollListener()
      removeResizeListener()
    }
  }, [editor, rootElement])
}
