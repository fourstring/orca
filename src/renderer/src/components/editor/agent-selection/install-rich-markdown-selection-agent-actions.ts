import { useEffect, useLayoutEffect, useRef } from 'react'
import type { Editor as TipTapEditor } from '@tiptap/react'
import { useAppStore } from '@/store/index'
import './editor-selection-agent-portal-host'
import {
  attachDomOfferEventListeners,
  createDomSelectionOfferController,
  dispatchDomSelectionAgentShortcut
} from './dom-selection-offer-controller'
import {
  matchOpenInlineChatShortcut,
  readRichMarkdownEditorSelection,
  resolveRichMarkdownRelativePath,
  type CapturedEditorSelection
} from './editor-surface-selection-readers'
import {
  registerInlineChatSurface,
  type InlineChatSurfaceRegistrationDescriptor,
  type InlineChatSurfaceRegistrationHandle
} from '@/components/inline-chat/inline-chat-surface-registry'
import {
  buildRichMarkdownInlineChatOffer,
  captureVerifiedRichMarkdownInlineChatSelection,
  hasLiveRichMarkdownInlineChatSelection,
  openRichMarkdownInlineChat,
  type RichMarkdownInlineChatActionArgs
} from './inline-chat-rich-markdown-action-binding'
import type { InlineChatSelectionContext } from './inline-chat-selection-eligibility'
import { canDispatchRichMarkdownInlineChatShortcut } from './inline-chat-shortcut-focus'

export type RichMarkdownAgentSelectionOptions = {
  readonly filePath: string
  readonly worktreeId: string
  readonly viewStateId?: string | null
  readonly markdownAnnotationFilePath?: string
  readonly review: { readonly markdownSourceLineOffsetRef: { readonly current: number } }
  readonly markdownSource?: string | null
  readonly flushPendingEdit?: () => boolean
  readonly hasPendingEdit?: () => boolean
  readonly requireProvenLiveDraft?: boolean
  readonly inlineChat?: InlineChatSelectionContext
}

export function useRichMarkdownAgentSelection(
  editor: TipTapEditor | null,
  rootElement: HTMLDivElement | null,
  options: RichMarkdownAgentSelectionOptions
): void {
  const {
    filePath,
    worktreeId,
    viewStateId,
    markdownAnnotationFilePath,
    markdownSource,
    requireProvenLiveDraft,
    inlineChat
  } = options
  const latestRef = useRef(options)
  const dismissRef = useRef<(() => void) | null>(null)
  const surfaceRegRef = useRef<InlineChatSurfaceRegistrationHandle | null>(null)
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
    const getRichInlineChatArgs = (): RichMarkdownInlineChatActionArgs => ({
      editor,
      viewStateId: latestRef.current.viewStateId,
      root: rootElement,
      filePath: latestRef.current.filePath,
      worktreeId: latestRef.current.worktreeId,
      markdownAnnotationFilePath: latestRef.current.markdownAnnotationFilePath,
      markdownSource: latestRef.current.markdownSource,
      flushPendingEdit: latestRef.current.flushPendingEdit,
      hasPendingEdit: latestRef.current.hasPendingEdit,
      requireProvenLiveDraft: latestRef.current.requireProvenLiveDraft,
      inlineChat: latestRef.current.inlineChat,
      getFreshArgs: getRichInlineChatArgs
    })
    const buildSurfaceDescriptor = (): InlineChatSurfaceRegistrationDescriptor => ({
      fileId:
        latestRef.current.inlineChat?.fileId ?? latestRef.current.inlineChat?.openFile?.id ?? null,
      viewStateId: latestRef.current.viewStateId ?? null,
      sectionKey: null,
      side: null,
      surfaceKind: 'rich-markdown',
      hasLiveSelection: () => hasLiveRichMarkdownInlineChatSelection(getRichInlineChatArgs()),
      captureVerifiedSelection: () =>
        captureVerifiedRichMarkdownInlineChatSelection(getRichInlineChatArgs())
    })
    const surfaceReg = registerInlineChatSurface(buildSurfaceDescriptor())
    surfaceRegRef.current = surfaceReg
    const ctl = createDomSelectionOfferController({
      surface: 'rich-markdown',
      root: rootElement,
      readCurrent,
      readInlineChatOffer: (point) =>
        buildRichMarkdownInlineChatOffer(getRichInlineChatArgs(), point),
      getWorktreeId: () => latestRef.current.worktreeId
    })
    dismissRef.current = ctl.dismiss

    const onSelectionUpdate = (): void => {
      const empty = editor.state.selection.empty
      surfaceReg.notifySelectionChanged(true, empty ? false : undefined)
      if (empty) {
        ctl.markSelectionChanged(false)
        ctl.dismiss()
        return
      }
      ctl.markSelectionChanged(true)
    }
    const onFocus = (): void => {
      surfaceReg.notifySelectionChanged(true, editor.state.selection.empty ? false : undefined)
    }
    const onDocUpdate = (): void => {
      surfaceReg.notifySelectionChanged(false, editor.state.selection.empty ? false : undefined)
      ctl.dismiss()
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      if (
        matchOpenInlineChatShortcut(event) &&
        canDispatchRichMarkdownInlineChatShortcut(editor, event) &&
        openRichMarkdownInlineChat(getRichInlineChatArgs())
      ) {
        ctl.dismiss()
        event.preventDefault()
        event.stopPropagation()
        return
      }
      dispatchDomSelectionAgentShortcut({
        event,
        root: rootElement,
        worktreeId: latestRef.current.worktreeId,
        readCurrent: () => readCurrent(null),
        dismiss: ctl.dismiss
      })
    }

    editor.on('selectionUpdate', onSelectionUpdate)
    editor.on('focus', onFocus)
    editor.on('update', onDocUpdate)
    editor.on('blur', ctl.dismiss)
    const detachDomListeners = attachDomOfferEventListeners(rootElement, ctl, onKeyDown)
    return () => {
      dismissRef.current = null
      surfaceRegRef.current = null
      surfaceReg.dispose()
      ctl.dismiss()
      editor.off('selectionUpdate', onSelectionUpdate)
      editor.off('focus', onFocus)
      editor.off('update', onDocUpdate)
      editor.off('blur', ctl.dismiss)
      detachDomListeners()
    }
  }, [editor, rootElement])

  // Invalidate any stale floating offer when document source or owner identity changes.
  const ownerFileId = inlineChat?.fileId
  const ownerRuntimeEnvId = inlineChat?.runtimeEnvironmentId
  const ownerDisabled = inlineChat?.disabled
  const ownerBaselineText = inlineChat?.baselineText
  useEffect(() => {
    dismissRef.current?.()
    if (surfaceRegRef.current && editor && rootElement) {
      const getRichInlineChatArgs = (): RichMarkdownInlineChatActionArgs => ({
        editor,
        viewStateId: latestRef.current.viewStateId,
        root: rootElement,
        filePath: latestRef.current.filePath,
        worktreeId: latestRef.current.worktreeId,
        markdownAnnotationFilePath: latestRef.current.markdownAnnotationFilePath,
        markdownSource: latestRef.current.markdownSource,
        flushPendingEdit: latestRef.current.flushPendingEdit,
        hasPendingEdit: latestRef.current.hasPendingEdit,
        requireProvenLiveDraft: latestRef.current.requireProvenLiveDraft,
        inlineChat: latestRef.current.inlineChat,
        getFreshArgs: getRichInlineChatArgs
      })
      surfaceRegRef.current.update({
        fileId: ownerFileId ?? latestRef.current.inlineChat?.openFile?.id ?? null,
        viewStateId: viewStateId ?? null,
        sectionKey: null,
        side: null,
        surfaceKind: 'rich-markdown',
        hasLiveSelection: () => hasLiveRichMarkdownInlineChatSelection(getRichInlineChatArgs()),
        captureVerifiedSelection: () =>
          captureVerifiedRichMarkdownInlineChatSelection(getRichInlineChatArgs())
      })
    }
  }, [
    editor,
    rootElement,
    filePath,
    worktreeId,
    viewStateId,
    markdownAnnotationFilePath,
    markdownSource,
    requireProvenLiveDraft,
    ownerFileId,
    ownerRuntimeEnvId,
    ownerDisabled,
    ownerBaselineText
  ])
}
