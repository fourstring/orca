import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { isSelectionChangeFromCopyClamp } from '../../../../../shared/native-chat/input/quotes/native-chat-quote-selection'
import './editor-selection-agent-portal-host'
import {
  attachDomOfferEventListeners,
  createDomSelectionOfferController,
  dispatchDomSelectionAgentShortcut
} from './dom-selection-offer-controller'
import { clearFloatingSelectionOffer } from './editor-selection-agent-menu-state'
import {
  matchOpenInlineChatShortcut,
  readDomMarkdownPreviewSelection,
  type CapturedEditorSelection
} from './editor-surface-selection-readers'
import {
  registerInlineChatSurface,
  type InlineChatSurfaceRegistrationDescriptor,
  type InlineChatSurfaceRegistrationHandle
} from '@/components/inline-chat/inline-chat-surface-registry'
import {
  buildMarkdownPreviewInlineChatOffer,
  captureVerifiedMarkdownPreviewInlineChatSelection,
  hasLiveMarkdownPreviewInlineChatSelection,
  openMarkdownPreviewInlineChat,
  type MarkdownPreviewInlineChatActionArgs
} from './inline-chat-markdown-action-binding'
import type { InlineChatSelectionContext } from './inline-chat-selection-eligibility'
import { canDispatchMarkdownPreviewInlineChatShortcut } from './inline-chat-shortcut-focus'
export {
  useRichMarkdownAgentSelection,
  type RichMarkdownAgentSelectionOptions
} from './install-rich-markdown-selection-agent-actions'

function isDomSelectionInsideRoot(root: HTMLElement): boolean {
  const selection = document.getSelection()
  if (!selection || selection.rangeCount === 0) {
    return false
  }
  const anchorInside = selection.anchorNode !== null && root.contains(selection.anchorNode)
  const focusInside = selection.focusNode !== null && root.contains(selection.focusNode)
  return anchorInside || focusInside
}

export function useMarkdownPreviewSelectionAgentActions(options: {
  rootRef: RefObject<HTMLElement | null>
  content: string
  relativePath: string | null
  worktreeId: string | null
  viewStateId?: string | null
  requireProvenLiveDraft?: boolean
  inlineChat?: InlineChatSelectionContext
}): void {
  const {
    rootRef,
    content,
    relativePath,
    worktreeId,
    viewStateId,
    requireProvenLiveDraft,
    inlineChat
  } = options
  const latestRef = useRef(options)
  const dismissRef = useRef<(() => void) | null>(null)
  const surfaceRegRef = useRef<InlineChatSurfaceRegistrationHandle | null>(null)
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
      const {
        content: curContent,
        relativePath: relPath,
        worktreeId: curWorktreeId
      } = latestRef.current
      return relPath
        ? readDomMarkdownPreviewSelection({
            root,
            content: curContent,
            relativePath: relPath,
            worktreeId: curWorktreeId,
            pointerPoint: point
          })
        : null
    }
    const getPreviewInlineChatArgs = (): MarkdownPreviewInlineChatActionArgs => ({
      root,
      viewStateId: latestRef.current.viewStateId,
      content: latestRef.current.content,
      relativePath: latestRef.current.relativePath,
      worktreeId: latestRef.current.worktreeId,
      requireProvenLiveDraft: latestRef.current.requireProvenLiveDraft,
      inlineChat: latestRef.current.inlineChat,
      getFreshArgs: getPreviewInlineChatArgs
    })
    const buildSurfaceDescriptor = (): InlineChatSurfaceRegistrationDescriptor => ({
      fileId:
        latestRef.current.inlineChat?.fileId ?? latestRef.current.inlineChat?.openFile?.id ?? null,
      viewStateId: latestRef.current.viewStateId ?? null,
      sectionKey: null,
      side: null,
      surfaceKind: 'markdown-preview',
      hasLiveSelection: () => hasLiveMarkdownPreviewInlineChatSelection(getPreviewInlineChatArgs()),
      captureVerifiedSelection: () =>
        captureVerifiedMarkdownPreviewInlineChatSelection(getPreviewInlineChatArgs())
    })
    const surfaceReg = registerInlineChatSurface(buildSurfaceDescriptor())
    surfaceRegRef.current = surfaceReg
    const ctl = createDomSelectionOfferController({
      surface: 'markdown-preview',
      root,
      readCurrent,
      readInlineChatOffer: (point) =>
        buildMarkdownPreviewInlineChatOffer(getPreviewInlineChatArgs(), point),
      getWorktreeId: () => latestRef.current.worktreeId
    })
    dismissRef.current = ctl.dismiss

    let hadSelectionInsideRoot = isDomSelectionInsideRoot(root)
    const onSelectionChange = (event: Event): void => {
      const insideRoot = isDomSelectionInsideRoot(root)
      if (!insideRoot) {
        if (hadSelectionInsideRoot) {
          hadSelectionInsideRoot = false
          surfaceReg.notifySelectionChanged(false, false)
          ctl.markSelectionChanged(false)
          clearFloatingSelectionOffer(ctl.ownerId)
        }
        return
      }
      hadSelectionInsideRoot = true
      const selection = document.getSelection()
      if (!selection || selection.isCollapsed) {
        surfaceReg.notifySelectionChanged(true, false)
        ctl.markSelectionChanged(false)
        clearFloatingSelectionOffer(ctl.ownerId)
        return
      }
      surfaceReg.notifySelectionChanged(true)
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
    const onRootInteract = (): void => {
      surfaceReg.notifySelectionChanged(true)
    }
    const onKeyDown = (event: KeyboardEvent): void => {
      const targetInside = event.target instanceof Node && root.contains(event.target)
      const focusInside = document.activeElement !== null && root.contains(document.activeElement)
      if (!targetInside && !focusInside) {
        return
      }
      if (
        matchOpenInlineChatShortcut(event) &&
        canDispatchMarkdownPreviewInlineChatShortcut(root, event) &&
        openMarkdownPreviewInlineChat(getPreviewInlineChatArgs())
      ) {
        ctl.dismiss()
        event.preventDefault()
        event.stopPropagation()
        return
      }
      dispatchDomSelectionAgentShortcut({
        event,
        root,
        worktreeId: latestRef.current.worktreeId,
        readCurrent: () => readCurrent(null),
        dismiss: ctl.dismiss
      })
    }

    document.addEventListener('selectionchange', onSelectionChange)
    root.addEventListener('pointerdown', onRootInteract, true)
    root.addEventListener('focusin', onRootInteract, true)
    const detachDomListeners = attachDomOfferEventListeners(root, ctl, onKeyDown)
    return () => {
      dismissRef.current = null
      surfaceRegRef.current = null
      surfaceReg.dispose()
      ctl.dismiss()
      document.removeEventListener('selectionchange', onSelectionChange)
      root.removeEventListener('pointerdown', onRootInteract, true)
      root.removeEventListener('focusin', onRootInteract, true)
      detachDomListeners()
    }
  }, [enabled, rootRef])

  // Invalidate any stale floating offer when preview content or owner identity changes.
  const ownerFileId = inlineChat?.fileId
  const ownerSourceFileId = inlineChat?.sourceFileId
  const ownerRuntimeEnvId = inlineChat?.runtimeEnvironmentId
  const ownerDisabled = inlineChat?.disabled
  useEffect(() => {
    dismissRef.current?.()
    if (surfaceRegRef.current && rootRef.current) {
      const root = rootRef.current
      const getPreviewInlineChatArgs = (): MarkdownPreviewInlineChatActionArgs => ({
        root,
        viewStateId: latestRef.current.viewStateId,
        content: latestRef.current.content,
        relativePath: latestRef.current.relativePath,
        worktreeId: latestRef.current.worktreeId,
        requireProvenLiveDraft: latestRef.current.requireProvenLiveDraft,
        inlineChat: latestRef.current.inlineChat,
        getFreshArgs: getPreviewInlineChatArgs
      })
      surfaceRegRef.current.update({
        fileId: ownerFileId ?? latestRef.current.inlineChat?.openFile?.id ?? null,
        viewStateId: viewStateId ?? null,
        sectionKey: null,
        side: null,
        surfaceKind: 'markdown-preview',
        hasLiveSelection: () =>
          hasLiveMarkdownPreviewInlineChatSelection(getPreviewInlineChatArgs()),
        captureVerifiedSelection: () =>
          captureVerifiedMarkdownPreviewInlineChatSelection(getPreviewInlineChatArgs())
      })
    }
  }, [
    content,
    relativePath,
    worktreeId,
    viewStateId,
    requireProvenLiveDraft,
    ownerFileId,
    ownerSourceFileId,
    ownerRuntimeEnvId,
    ownerDisabled,
    rootRef
  ])
}
