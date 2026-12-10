import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import type { editor as monacoEditor } from 'monaco-editor'
import { translate } from '@/i18n/i18n'
import { addViewportSizeChangeListener } from '@/lib/window-activity/viewport-size-change-listener'
import type { CrossWindowSelectionDeliveryMode } from '../../../../../shared/multi-window/global-agent-directory-types'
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
  readMonacoEditorSelection,
  resolveEnclosingDialogContainer,
  type CapturedEditorSelection,
  type MonacoSelectionMeta
} from './editor-surface-selection-readers'

export {
  AGENT_SELECTION_DELIVER_METHOD,
  AGENT_SELECTION_LAUNCH_METHOD,
  AGENT_SELECTION_RPC_NAMESPACE,
  registerCrossWindowAgentSelectionDeliverer,
  type CrossWindowAgentSelectionDeliverer
} from './editor-selection-agent-delivery'
export {
  closeEditorSelectionAgentMenu,
  openEditorSelectionAgentMenu
} from './editor-selection-agent-menu-state'
export {
  useMarkdownPreviewSelectionAgentActions,
  useRichMarkdownAgentSelection
} from './install-markdown-selection-agent-actions'

let nextMonacoOwnerSequence = 1
// Monaco reveals the end of a keyboard selection on the next frame; re-anchor instead of dismissing.
const SELECTION_REVEAL_SCROLL_GRACE_MS = 150

export function installMonacoEditorSelectionAgentActions(options: {
  editor: monacoEditor.IStandaloneCodeEditor
  getMeta: () => MonacoSelectionMeta
}): () => void {
  const { editor: editorInstance, getMeta } = options
  const ownerId = `monaco:${nextMonacoOwnerSequence++}`
  const domNode = editorInstance.getContainerDomNode()
  let timer: number | null = null
  let selectionChanged = false
  let pointerDownInEditor = false
  let lastSelectionChangeAt = 0

  const clearTimer = (): void => {
    if (timer !== null) {
      window.clearTimeout(timer)
      timer = null
    }
  }
  const dismissOffer = (): void => {
    clearTimer()
    clearFloatingSelectionOffer(ownerId)
  }

  const readCurrent = (): {
    captured: CapturedEditorSelection
    worktreeId: string | null
  } | null => {
    const meta = getMeta()
    const captured = readMonacoEditorSelection(editorInstance, meta)
    return captured ? { captured, worktreeId: meta.worktreeId ?? null } : null
  }

  const triggerMode = (mode: CrossWindowSelectionDeliveryMode): boolean => {
    const current = readCurrent()
    if (!current) {
      return false
    }
    dismissOffer()
    openMenuForCapturedSelection(
      current.captured,
      mode,
      current.worktreeId,
      resolveEnclosingDialogContainer(domNode)
    )
    return true
  }

  const offerIfSettled = (delayMs = 0): void => {
    if (!selectionChanged || pointerDownInEditor) {
      return
    }
    selectionChanged = false
    clearTimer()
    timer = window.setTimeout(() => {
      timer = null
      if (!editorInstance.hasTextFocus()) {
        clearFloatingSelectionOffer(ownerId)
        return
      }
      const current = readCurrent()
      if (!current) {
        clearFloatingSelectionOffer(ownerId)
        return
      }
      setFloatingSelectionOffer({
        ownerId,
        rect: current.captured.rect,
        preferredSide: current.captured.preferredSide,
        contextElement: domNode,
        portalContainer: resolveEnclosingDialogContainer(domNode),
        selection: current.captured.payload,
        sourceWorktreeId: current.worktreeId
      })
    }, delayMs)
  }

  const standaloneActions = [
    editorInstance.addAction({
      id: 'orca.agentSelection.addToChat',
      label: translate('components.native-chat.addSelectionToChat', 'Add to chat'),
      precondition: 'editorHasSelection',
      contextMenuGroupId: '9_cutcopypaste',
      contextMenuOrder: 5,
      run: () => {
        triggerMode('add-to-chat')
      }
    }),
    editorInstance.addAction({
      id: 'orca.agentSelection.sendToAgent',
      label: translate('editor.agentSelection.sendToAgent', 'Send to agent'),
      precondition: 'editorHasSelection',
      contextMenuGroupId: '9_cutcopypaste',
      contextMenuOrder: 6,
      run: () => {
        triggerMode('send')
      }
    })
  ]

  const selectionSub = editorInstance.onDidChangeCursorSelection((event) => {
    if (event.source === 'restoreState') {
      return
    }
    if (event.selection.isEmpty()) {
      selectionChanged = false
      lastSelectionChangeAt = 0
      dismissOffer()
      return
    }
    selectionChanged = true
    lastSelectionChangeAt = performance.now()
  })
  const scrollSub = editorInstance.onDidScrollChange(() => {
    if (
      !pointerDownInEditor &&
      lastSelectionChangeAt > 0 &&
      performance.now() - lastSelectionChangeAt <= SELECTION_REVEAL_SCROLL_GRACE_MS
    ) {
      selectionChanged = true
      offerIfSettled(0)
      return
    }
    dismissOffer()
  })
  const blurSub = editorInstance.onDidBlurEditorText(dismissOffer)

  const onKeyDown = (event: KeyboardEvent): void => {
    if (!editorInstance.hasTextFocus()) {
      return
    }
    const mode = matchSelectionAgentShortcut(event)
    if (!mode || event.repeat || !triggerMode(mode)) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
  }
  const onPointerDown = (): void => {
    pointerDownInEditor = true
    dismissOffer()
  }
  const onWindowMouseUp = (event: MouseEvent): void => {
    const wasInEditor = pointerDownInEditor
    pointerDownInEditor = false
    if (wasInEditor && event.button === 0) {
      offerIfSettled(event.detail === 2 ? DOUBLE_CLICK_SETTLE_MS : 0)
    }
  }
  const onKeyUp = (): void => offerIfSettled(0)

  domNode.addEventListener('keydown', onKeyDown, true)
  domNode.addEventListener('pointerdown', onPointerDown, true)
  domNode.addEventListener('keyup', onKeyUp, true)
  window.addEventListener('mouseup', onWindowMouseUp)
  window.addEventListener('blur', dismissOffer)
  const removeAncestorScrollListener = installAncestorScrollDismissListener(domNode, dismissOffer)
  const removeResizeListener = addViewportSizeChangeListener(dismissOffer)

  let disposed = false
  const dispose = (): void => {
    if (disposed) {
      return
    }
    disposed = true
    dismissOffer()
    selectionSub.dispose()
    scrollSub.dispose()
    blurSub.dispose()
    disposeSub.dispose()
    for (const action of standaloneActions) {
      action.dispose()
    }
    domNode.removeEventListener('keydown', onKeyDown, true)
    domNode.removeEventListener('pointerdown', onPointerDown, true)
    domNode.removeEventListener('keyup', onKeyUp, true)
    window.removeEventListener('mouseup', onWindowMouseUp)
    window.removeEventListener('blur', dismissOffer)
    removeAncestorScrollListener()
    removeResizeListener()
  }
  const disposeSub = editorInstance.onDidDispose(dispose)
  return dispose
}

export function useMonacoEditorSelectionAgentActions(options: {
  editor: monacoEditor.IStandaloneCodeEditor | null
  relativePath: string
  language?: string | null
  side?: 'original' | 'modified'
  worktreeId?: string | null
}): void {
  const { editor, relativePath, language, side, worktreeId } = options
  const metaRef = useRef<MonacoSelectionMeta>({
    relativePath,
    languageId: language,
    side,
    worktreeId
  })
  useLayoutEffect(() => {
    metaRef.current = { relativePath, languageId: language, side, worktreeId }
  })

  useEffect(() => {
    if (!editor) {
      return undefined
    }
    return installMonacoEditorSelectionAgentActions({
      editor,
      getMeta: () => metaRef.current
    })
  }, [editor])
}

export type DiffViewerSelectionMeta = {
  readonly relativePath: string
  readonly originalRelativePath?: string
  readonly language?: string | null
  readonly worktreeId?: string | null
}

export function useDiffViewerSelection(
  diffEditorRef: RefObject<monacoEditor.IStandaloneDiffEditor | null>,
  mountedEditor: monacoEditor.ICodeEditor | null,
  meta: DiffViewerSelectionMeta
): void {
  const metaRef = useRef({
    relativePath: meta.relativePath,
    originalRelativePath: meta.originalRelativePath ?? meta.relativePath,
    language: meta.language,
    worktreeId: meta.worktreeId
  })
  useLayoutEffect(() => {
    metaRef.current = {
      relativePath: meta.relativePath,
      originalRelativePath: meta.originalRelativePath ?? meta.relativePath,
      language: meta.language,
      worktreeId: meta.worktreeId
    }
  })

  useEffect(() => {
    const diffEditor = mountedEditor ? diffEditorRef.current : null
    if (!diffEditor) {
      return undefined
    }
    const disposeOriginal = installMonacoEditorSelectionAgentActions({
      editor: diffEditor.getOriginalEditor(),
      getMeta: () => ({
        relativePath: metaRef.current.originalRelativePath,
        languageId: metaRef.current.language,
        side: 'original',
        worktreeId: metaRef.current.worktreeId
      })
    })
    const disposeModified = installMonacoEditorSelectionAgentActions({
      editor: diffEditor.getModifiedEditor(),
      getMeta: () => ({
        relativePath: metaRef.current.relativePath,
        languageId: metaRef.current.language,
        side: 'modified',
        worktreeId: metaRef.current.worktreeId
      })
    })
    return () => {
      disposeOriginal()
      disposeModified()
    }
  }, [diffEditorRef, mountedEditor])
}
