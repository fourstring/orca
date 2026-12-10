import {
  fencedCode,
  sanitizeCrossWindowSelectionText,
  truncateUtf8Body
} from '../../../../../shared/editor/selection-text-sanitization'
import type { FormattedEditorSelectionPayload } from '../../../../../shared/multi-window/global-agent-directory-types'

export const MAX_CROSS_WINDOW_SELECTION_BYTES = 256 * 1024

export type FormatCrossWindowEditorSelectionArgs = {
  selectedText: string
  relativeFilePath: string
  startLine: number
  endLine: number
  languageId?: string | null
  side?: 'original' | 'modified'
  sourceWorktreeId?: string | null
  executionHostId?: string | null
  maxBytes?: number
}

const SAFE_LANGUAGE_ID = /^[A-Za-z0-9-]+$/

function formatSelectionHeader(args: {
  relativeFilePath: string
  startLine: number
  endLine: number
  side?: 'original' | 'modified'
}): string {
  const lineRange =
    args.startLine === args.endLine ? `L${args.startLine}` : `L${args.startLine}-L${args.endLine}`
  const location = `${args.relativeFilePath}:${lineRange}`
  return args.side === 'original' ? `(base) ${location}` : location
}

export function formatCrossWindowEditorSelection(
  args: FormatCrossWindowEditorSelectionArgs
): FormattedEditorSelectionPayload {
  const sanitizedText = sanitizeCrossWindowSelectionText(args.selectedText)
  const { body, byteLength, truncated } = truncateUtf8Body(
    sanitizedText,
    args.maxBytes ?? MAX_CROSS_WINDOW_SELECTION_BYTES
  )
  const header = formatSelectionHeader(args)
  const safeLanguage =
    typeof args.languageId === 'string' && SAFE_LANGUAGE_ID.test(args.languageId)
      ? args.languageId
      : ''
  const fenced = fencedCode(body, safeLanguage)
  const formattedPrompt = truncated
    ? `${header}\n${fenced}\n[...truncated at 256 KB]`
    : `${header}\n${fenced}`

  return {
    formattedPrompt,
    relativeFilePath: args.relativeFilePath,
    startLine: args.startLine,
    endLine: args.endLine,
    ...(args.side !== undefined ? { side: args.side } : {}),
    sourceWorktreeId: args.sourceWorktreeId ?? null,
    executionHostId: args.executionHostId ?? null,
    truncated,
    byteLength
  }
}
