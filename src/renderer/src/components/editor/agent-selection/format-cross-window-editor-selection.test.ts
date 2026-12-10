import { expect, it } from 'vitest'
import {
  formatCrossWindowEditorSelection,
  MAX_CROSS_WINDOW_SELECTION_BYTES
} from './format-cross-window-editor-selection'

it('rejects unsafe languageId and preserves routing metadata in formatted output', () => {
  const result = formatCrossWindowEditorSelection({
    selectedText: 'const x = 1',
    relativeFilePath: 'src/app.ts',
    startLine: 5,
    endLine: 5,
    languageId: 'ts\n```malicious',
    sourceWorktreeId: 'wt-1',
    executionHostId: null
  })

  expect(result.truncated).toBe(false)
  expect(result.sourceWorktreeId).toBe('wt-1')
  expect(result.executionHostId).toBeNull()
  expect(result.formattedPrompt).toBe('src/app.ts:L5\n```\nconst x = 1\n```')
})

it('formats original diff side with (base) header and preserves safe languageId', () => {
  const result = formatCrossWindowEditorSelection({
    selectedText: 'export const x = 1',
    relativeFilePath: 'src/foo.ts',
    startLine: 10,
    endLine: 15,
    languageId: 'typescript',
    side: 'original'
  })

  expect(result.side).toBe('original')
  expect(result.truncated).toBe(false)
  expect(result.byteLength).toBe(18)
  expect(result.formattedPrompt).toBe(
    '(base) src/foo.ts:L10-L15\n```typescript\nexport const x = 1\n```'
  )
})

it('appends the truncation footer when maxBytes is exceeded', () => {
  expect(MAX_CROSS_WINDOW_SELECTION_BYTES).toBe(262144)

  const result = formatCrossWindowEditorSelection({
    selectedText: 'abcdefghij',
    relativeFilePath: 'src/large.ts',
    startLine: 1,
    endLine: 2,
    languageId: 'typescript',
    maxBytes: 4
  })

  expect(result.truncated).toBe(true)
  expect(result.byteLength).toBe(4)
  expect(result.formattedPrompt).toBe(
    'src/large.ts:L1-L2\n```typescript\nabcd\n```\n[...truncated at 256 KB]'
  )
})
