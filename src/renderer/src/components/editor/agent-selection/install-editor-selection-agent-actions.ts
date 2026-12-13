import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import type { editor as monacoEditor } from 'monaco-editor'
import type { InlineChatDiffLayout } from '@/components/inline-chat/inline-chat-surface-registry'
import type { MonacoSelectionMeta } from './editor-surface-selection-readers'
import type { InlineChatSelectionContext } from './inline-chat-selection-eligibility'
import {
  installMonacoEditorSelectionAgentActions,
  type MonacoSelectionAgentActionHandle
} from './monaco-selection-agent-installer'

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
export { installMonacoEditorSelectionAgentActions }

export function useMonacoEditorSelectionAgentActions(options: {
  editor: monacoEditor.IStandaloneCodeEditor | null
  relativePath: string
  language?: string | null
  side?: 'original' | 'modified'
  worktreeId?: string | null
  viewStateId?: string | null
  sectionKey?: string | null
  requireProvenLiveDraft?: boolean
  inlineChat?: InlineChatSelectionContext
}): void {
  const {
    editor,
    relativePath,
    language,
    side,
    worktreeId,
    viewStateId,
    sectionKey,
    requireProvenLiveDraft,
    inlineChat
  } = options
  const metaRef = useRef<MonacoSelectionMeta>({
    relativePath,
    languageId: language,
    side,
    worktreeId,
    viewStateId,
    sectionKey,
    requireProvenLiveDraft,
    inlineChat
  })
  const handleRef = useRef<MonacoSelectionAgentActionHandle | null>(null)
  useLayoutEffect(() => {
    metaRef.current = {
      relativePath,
      languageId: language,
      side,
      worktreeId,
      viewStateId,
      sectionKey,
      requireProvenLiveDraft,
      inlineChat
    }
  })

  useEffect(() => {
    if (!editor) {
      return undefined
    }
    const dispose = installMonacoEditorSelectionAgentActions({
      editor,
      getMeta: () => metaRef.current,
      onHandle: (handle) => {
        handleRef.current = handle
      }
    })
    return () => {
      handleRef.current = null
      dispose()
    }
  }, [editor])

  const ownerFileId = inlineChat?.fileId
  const ownerRuntimeEnvId = inlineChat?.runtimeEnvironmentId
  const ownerDisabled = inlineChat?.disabled
  const ownerCombinedArea = inlineChat?.combinedSectionArea
  useEffect(() => {
    handleRef.current?.dismissOffer()
    handleRef.current?.syncInlineChatAvailability()
  }, [
    relativePath,
    side,
    worktreeId,
    viewStateId,
    sectionKey,
    requireProvenLiveDraft,
    ownerFileId,
    ownerRuntimeEnvId,
    ownerDisabled,
    ownerCombinedArea
  ])
}

export type DiffViewerSelectionMeta = {
  readonly relativePath: string
  readonly originalRelativePath?: string
  readonly language?: string | null
  readonly worktreeId?: string | null
  readonly viewStateId?: string | null
  readonly sectionKey?: string | null
  readonly effectiveDiffLayout?: InlineChatDiffLayout | null
  readonly modifiedRequireProvenLiveDraft?: boolean
  readonly inlineChat?: InlineChatSelectionContext
  readonly originalInlineChat?: InlineChatSelectionContext
  readonly modifiedInlineChat?: InlineChatSelectionContext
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
    worktreeId: meta.worktreeId,
    viewStateId: meta.viewStateId,
    sectionKey: meta.sectionKey,
    effectiveDiffLayout: meta.effectiveDiffLayout,
    modifiedRequireProvenLiveDraft: meta.modifiedRequireProvenLiveDraft,
    inlineChat: meta.inlineChat,
    originalInlineChat: meta.originalInlineChat,
    modifiedInlineChat: meta.modifiedInlineChat
  })
  const originalHandleRef = useRef<MonacoSelectionAgentActionHandle | null>(null)
  const modifiedHandleRef = useRef<MonacoSelectionAgentActionHandle | null>(null)
  useLayoutEffect(() => {
    metaRef.current = {
      relativePath: meta.relativePath,
      originalRelativePath: meta.originalRelativePath ?? meta.relativePath,
      language: meta.language,
      worktreeId: meta.worktreeId,
      viewStateId: meta.viewStateId,
      sectionKey: meta.sectionKey,
      effectiveDiffLayout: meta.effectiveDiffLayout,
      modifiedRequireProvenLiveDraft: meta.modifiedRequireProvenLiveDraft,
      inlineChat: meta.inlineChat,
      originalInlineChat: meta.originalInlineChat,
      modifiedInlineChat: meta.modifiedInlineChat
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
        worktreeId: metaRef.current.worktreeId,
        viewStateId: metaRef.current.viewStateId,
        sectionKey: metaRef.current.sectionKey,
        effectiveDiffLayout: metaRef.current.effectiveDiffLayout,
        inlineChat: metaRef.current.originalInlineChat ?? metaRef.current.inlineChat
      }),
      onHandle: (handle) => {
        originalHandleRef.current = handle
      }
    })
    const disposeModified = installMonacoEditorSelectionAgentActions({
      editor: diffEditor.getModifiedEditor(),
      getMeta: () => ({
        relativePath: metaRef.current.relativePath,
        languageId: metaRef.current.language,
        side: 'modified',
        worktreeId: metaRef.current.worktreeId,
        viewStateId: metaRef.current.viewStateId,
        sectionKey: metaRef.current.sectionKey,
        effectiveDiffLayout: metaRef.current.effectiveDiffLayout,
        requireProvenLiveDraft: metaRef.current.modifiedRequireProvenLiveDraft,
        inlineChat: metaRef.current.modifiedInlineChat ?? metaRef.current.inlineChat
      }),
      onHandle: (handle) => {
        modifiedHandleRef.current = handle
      }
    })
    return () => {
      originalHandleRef.current = null
      modifiedHandleRef.current = null
      disposeOriginal()
      disposeModified()
    }
  }, [diffEditorRef, mountedEditor])

  const originalFileId = (meta.originalInlineChat ?? meta.inlineChat)?.fileId
  const modifiedFileId = (meta.modifiedInlineChat ?? meta.inlineChat)?.fileId
  const originalRuntimeEnvId = (meta.originalInlineChat ?? meta.inlineChat)?.runtimeEnvironmentId
  const modifiedRuntimeEnvId = (meta.modifiedInlineChat ?? meta.inlineChat)?.runtimeEnvironmentId
  const originalDisabled = (meta.originalInlineChat ?? meta.inlineChat)?.disabled
  const modifiedDisabled = (meta.modifiedInlineChat ?? meta.inlineChat)?.disabled
  const originalCombinedArea = (meta.originalInlineChat ?? meta.inlineChat)?.combinedSectionArea
  const modifiedCombinedArea = (meta.modifiedInlineChat ?? meta.inlineChat)?.combinedSectionArea
  useEffect(() => {
    originalHandleRef.current?.dismissOffer()
    originalHandleRef.current?.syncInlineChatAvailability()
    modifiedHandleRef.current?.dismissOffer()
    modifiedHandleRef.current?.syncInlineChatAvailability()
  }, [
    meta.relativePath,
    meta.originalRelativePath,
    meta.worktreeId,
    meta.viewStateId,
    meta.sectionKey,
    meta.effectiveDiffLayout,
    meta.modifiedRequireProvenLiveDraft,
    originalFileId,
    modifiedFileId,
    originalRuntimeEnvId,
    modifiedRuntimeEnvId,
    originalDisabled,
    modifiedDisabled,
    originalCombinedArea,
    modifiedCombinedArea
  ])
}
