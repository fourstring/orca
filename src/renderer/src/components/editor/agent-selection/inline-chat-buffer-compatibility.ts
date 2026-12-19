import type { editor as monacoEditor } from 'monaco-editor'
import {
  doesInlineChatDisplayedContentMatchSource,
  hasBareCarriageReturn,
  stripLeadingUtf8Bom
} from '../../../../../shared/inline-chat/inline-chat-path-validation'
import type { InlineChatSurfaceKind } from '@/store/slices/inline-chat/store-types'
import { getModelText } from '@/components/editor/model-lifetime/buffer-text/monaco-model-file-text'
import type { ResolvedInlineChatSelectionEligibility } from './inline-chat-selection-eligibility'

type ReadableMonacoModel =
  | (Pick<monacoEditor.ITextModel, 'getValue'> &
      Partial<Pick<monacoEditor.ITextModel, 'getValueLength'>>)
  | null
  | undefined

export const readMonacoModelValue = (model: ReadableMonacoModel): string | undefined =>
  model && typeof model.getValue === 'function' ? model.getValue() : undefined

export const readMonacoModelValueWithBom = (model: ReadableMonacoModel): string | undefined => {
  if (!model || typeof model.getValue !== 'function') {
    return undefined
  }
  if (typeof model.getValueLength === 'function') {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: getModelText only reads getValue and getValueLength.
    return getModelText(model as monacoEditor.ITextModel)
  }
  return model.getValue(undefined, true)
}

export function isInlineChatBufferCompatibleWithSource(
  expectedBufferText: string | undefined,
  eligible: Pick<
    ResolvedInlineChatSelectionEligibility,
    'isDiffOriginalSide' | 'viewTarget' | 'isDirty' | 'baselineText' | 'liveText'
  > & { readonly surfaceKind?: InlineChatSurfaceKind },
  requireProvenLiveDraft = false,
  liveText = eligible.liveText,
  expectedBufferWithBomText?: string
): boolean {
  const dirty = requireProvenLiveDraft || eligible.isDirty
  const writable =
    !eligible.isDiffOriginalSide &&
    (eligible.viewTarget.kind === 'working-tree' || eligible.viewTarget.kind === 'folder')
  if (
    (expectedBufferText !== undefined && hasBareCarriageReturn(expectedBufferText)) ||
    (typeof liveText === 'string' && hasBareCarriageReturn(liveText))
  ) {
    return false
  }
  const matchesMountedDirtyBuffer = (live: string): boolean =>
    live === expectedBufferText ||
    (expectedBufferWithBomText !== undefined && live === expectedBufferWithBomText)
  if (requireProvenLiveDraft) {
    return typeof liveText === 'string' && matchesMountedDirtyBuffer(liveText)
  }
  const base = eligible.baselineText
  const keepBom =
    eligible.surfaceKind === 'markdown-preview' || eligible.surfaceKind === 'rich-markdown'
  const norm = (source: string) => (keepBom ? source : stripLeadingUtf8Bom(source))
  if (
    !dirty &&
    typeof base === 'string' &&
    (hasBareCarriageReturn(base) ||
      (expectedBufferText !== undefined &&
        !doesInlineChatDisplayedContentMatchSource(expectedBufferText, norm(base))))
  ) {
    return false
  }
  if (writable && expectedBufferText !== undefined && typeof liveText === 'string') {
    return dirty
      ? matchesMountedDirtyBuffer(liveText)
      : doesInlineChatDisplayedContentMatchSource(expectedBufferText, norm(liveText))
  }
  return true
}
