import type { MutableRefObject } from 'react'
import type { editor } from 'monaco-editor'
import { useDiffViewerSelection } from '../../agent-selection/install-editor-selection-agent-actions'
import {
  buildDiffViewerInlineChatSelectionMeta,
  useDiffEditorEffectiveSideBySide,
  useDiffInlineChatAnchors
} from './diff-viewer-inline-chat-state'
import type { DiffViewerProps } from './diff-viewer-props'

export function useDiffViewerInlineChat(args: {
  diffEditorRef: MutableRefObject<editor.IStandaloneDiffEditor | null>
  mountedDiffEditor: editor.IStandaloneDiffEditor | null
  modifiedEditor: editor.IStandaloneCodeEditor | null
  props: DiffViewerProps
  language: string
  limited: boolean
  readModifiedFileText: (value: string) => string
}): void {
  const {
    diffEditorRef,
    mountedDiffEditor,
    modifiedEditor,
    props,
    language,
    limited,
    readModifiedFileText
  } = args
  const effectiveSideBySide = useDiffEditorEffectiveSideBySide(
    diffEditorRef,
    mountedDiffEditor,
    props.sideBySide
  )
  const baseSel = buildDiffViewerInlineChatSelectionMeta({
    fileRepoHeadSha: props.fileRepoHeadSha,
    relativePath: props.relativePath,
    originalRelativePath: props.originalRelativePath,
    language,
    worktreeId: props.worktreeId,
    viewStateId: props.inlineChatViewStateId ?? null,
    modelOwnerKey: props.modelOwnerKey,
    runtimeEnvironmentId: props.noteSource?.runtimeEnvironmentId,
    effectiveSideBySide,
    baseDisabled: (props.inlineChatDisabled ?? false) || limited || !props.modelOwnerKey,
    originalDisabled: props.inlineChatOriginalDisabled ?? false,
    modifiedDisabled: props.inlineChatModifiedDisabled ?? false,
    modifiedRequireProvenLiveDraft: props.inlineChatModifiedRequireLiveDraft ?? false,
    baselineText: props.inlineChatBaselineText,
    readModifiedModelFileText: (model) => readModifiedFileText(model.getValue())
  })
  const sel = {
    ...baseSel,
    originalInlineChat: { ...baseSel.originalInlineChat, baselineText: props.originalContent }
  }
  useDiffViewerSelection(diffEditorRef, modifiedEditor, sel)
  useDiffInlineChatAnchors(mountedDiffEditor, sel, props.originalContent, props.modifiedContent)
}
