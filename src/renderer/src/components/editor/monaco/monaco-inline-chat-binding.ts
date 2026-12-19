import type { editor } from 'monaco-editor'
import { useMonacoEditorSelectionAgentActions } from '../agent-selection/install-editor-selection-agent-actions'
import { useMonacoInlineChatAnchors } from '../../inline-chat/surfaces/use-monaco-anchors'

export type MonacoEditorInlineChatProps = {
  inlineChatBaselineText?: string | null
  inlineChatDisabled?: boolean
  inlineChatRequireProvenLiveDraft?: boolean
}

export function useMonacoEditorInlineChat(args: {
  editor: editor.IStandaloneCodeEditor | null
  fileId: string
  relativePath: string
  language: string
  worktreeId?: string
  viewStateId?: string
  runtimeEnvironmentId?: string | null
  content: string
  disabled: boolean
  baselineText?: string | null
  requireProvenLiveDraft: boolean
}): void {
  const {
    editor: mountedEditor,
    fileId,
    relativePath,
    language,
    worktreeId,
    viewStateId,
    runtimeEnvironmentId,
    content,
    disabled,
    baselineText,
    requireProvenLiveDraft
  } = args
  useMonacoEditorSelectionAgentActions({
    editor: mountedEditor,
    relativePath,
    language,
    worktreeId,
    viewStateId,
    requireProvenLiveDraft,
    inlineChat: {
      fileId,
      ...(runtimeEnvironmentId !== undefined ? { runtimeEnvironmentId } : {}),
      ...(baselineText !== undefined ? { baselineText } : {}),
      ...(disabled ? { disabled: true } : {})
    }
  })
  useMonacoInlineChatAnchors({
    editor: mountedEditor,
    relativePath,
    fileId,
    worktreeId,
    runtimeEnvironmentId,
    baselineText,
    liveText: content,
    disabled
  })
}
