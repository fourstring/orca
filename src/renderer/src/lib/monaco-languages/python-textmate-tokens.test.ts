import fs from 'node:fs'
import { createRequire } from 'node:module'
import { createHighlighterCore } from 'shiki/core'
import * as textmate from 'shiki/textmate'
import * as oniguruma from 'vscode-oniguruma'
import { beforeAll, describe, expect, it } from 'vitest'
import { toStandardTokenType } from 'monaco-editor/esm/vs/editor/common/languages/supports/tokenization.js'
import {
  loadPythonTextMateGrammar,
  mapPythonTextMateScopes,
  PYTHON_SCOPE_NAME
} from './python-textmate-tokens'
import { createTokensProvider } from './textmate-token-provider'
import type { TextMateCore } from '../syntax-highlighting/textmate-core'

const require = createRequire(import.meta.url)

let provider: ReturnType<typeof createTokensProvider>

beforeAll(async () => {
  const wasmBytes = fs.readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm'))
  await oniguruma.loadWASM(wasmBytes.buffer)

  const core = await createHighlighterCore({
    themes: [],
    langs: [],
    engine: {
      createScanner: (patterns) => {
        const scanner = oniguruma.createOnigScanner(
          patterns.map((pattern) => (typeof pattern === 'string' ? pattern : pattern.source))
        )
        return {
          findNextMatchSync: (text, startPosition) =>
            scanner.findNextMatchSync(
              typeof text === 'string' || text instanceof oniguruma.OnigString
                ? text
                : text.content,
              startPosition
            ),
          dispose: () => scanner.dispose()
        }
      },
      createString: (text) => oniguruma.createOnigString(text)
    }
  })
  const grammar = await loadPythonTextMateGrammar()
  // Loading twice mirrors markdown fenced python blocks sharing the editor TextMate core.
  await core.loadLanguage(grammar)
  await core.loadLanguage(grammar)
  const textMateCore: TextMateCore = { core, textmate }
  provider = createTokensProvider(
    textMateCore,
    core.getLanguage(grammar.name),
    PYTHON_SCOPE_NAME,
    mapPythonTextMateScopes
  )
})

function tokenizeDocument(
  source: string
): { line: string; tokens: { startIndex: number; scopes: string }[] }[] {
  let state = provider.getInitialState()
  return source.split('\n').map((line) => {
    const result = provider.tokenize(line, state)
    state = result.endState
    return { line, tokens: result.tokens }
  })
}

function scopeAt(
  tokenized: ReturnType<typeof tokenizeDocument>,
  lineNumber: number,
  needle: string
): string | undefined {
  const entry = tokenized[lineNumber - 1]
  const offset = entry.line.indexOf(needle)
  expect(offset, `expected ${JSON.stringify(needle)} on line ${lineNumber}`).toBeGreaterThanOrEqual(
    0
  )
  return entry.tokens.findLast((token) => token.startIndex <= offset)?.scopes
}

describe('Python TextMate tokenization', () => {
  it('keeps keywords and operators intact after multiline triple-quoted f-strings', () => {
    const source = [
      '# TODO: verify triple-quoted f-strings',
      'first = f"""',
      'hello "quoted" {{escaped}} {cls.__name__!r:^10}',
      'world\\n{kwargs.get("k", \'v\')}',
      '"""',
      "second = f'''inline",
      'nested {f"""inner {value}"""}',
      "'''",
      'raw_f = rf"""',
      'raw \\n {MAX_VAL}',
      '"""',
      'def compute(self, x: int) -> int:',
      '    if x > 0 and FLAG:',
      '        return x + 1',
      '    return 0'
    ].join('\n')

    const tokenized = tokenizeDocument(source)

    // Comment & codetag stay comment (StandardTokenType.Comment = 1).
    expect(scopeAt(tokenized, 1, '#')).toBe('comment')
    expect(scopeAt(tokenized, 1, 'TODO')).toBe('comment')
    expect(toStandardTokenType(scopeAt(tokenized, 1, 'TODO') ?? '')).toBe(1)

    // Triple-quoted f-string parts: prefix=keyword, literal=string, escapes=string.escape, `{`=keyword (non-string).
    expect(scopeAt(tokenized, 2, 'f"""')).toBe('keyword')
    expect(scopeAt(tokenized, 2, '"""')).toBe('string')
    expect(scopeAt(tokenized, 3, 'hello')).toBe('string')
    expect(scopeAt(tokenized, 3, '{{')).toBe('string.escape')
    expect(scopeAt(tokenized, 3, '{cls')).toBe('keyword')
    expect(toStandardTokenType(scopeAt(tokenized, 3, '{cls') ?? '')).toBe(0)
    expect(scopeAt(tokenized, 3, 'cls')).toBe('clsParameter')
    expect(scopeAt(tokenized, 4, '\\n')).toBe('string.escape')
    expect(scopeAt(tokenized, 4, 'get')).toBe('function')
    expect(scopeAt(tokenized, 4, '"k"')).toBe('string')
    expect(scopeAt(tokenized, 5, '"""')).toBe('string')

    // Subsequent triple-quoted f-strings (`f'''...'''` and `rf"""..."""`) must not invert string parity.
    expect(scopeAt(tokenized, 6, 'second')).toBe('')
    expect(scopeAt(tokenized, 6, '=')).toBe('operator')
    expect(scopeAt(tokenized, 8, "'''")).toBe('string')
    expect(scopeAt(tokenized, 9, 'rf')).toBe('keyword')
    expect(scopeAt(tokenized, 10, 'MAX_VAL')).toBe('variable.readonly')
    expect(scopeAt(tokenized, 11, '"""')).toBe('string')

    // Code after all triple-quoted f-strings keeps accurate lexical tokens (never trapped in string/comment).
    expect(scopeAt(tokenized, 12, 'def')).toBe('keyword')
    expect(scopeAt(tokenized, 12, 'compute')).toBe('function')
    expect(scopeAt(tokenized, 12, 'self')).toBe('selfParameter')
    expect(scopeAt(tokenized, 12, 'int')).toBe('type')
    expect(scopeAt(tokenized, 13, 'if')).toBe('keyword.flow')
    expect(scopeAt(tokenized, 13, '>')).toBe('operator')
    expect(scopeAt(tokenized, 13, 'and')).toBe('keyword')
    expect(scopeAt(tokenized, 13, 'FLAG')).toBe('variable.readonly')
    expect(scopeAt(tokenized, 14, 'return')).toBe('keyword.flow')
    expect(scopeAt(tokenized, 14, '+')).toBe('operator')
    expect(scopeAt(tokenized, 14, '1')).toBe('number')
    expect(scopeAt(tokenized, 15, 'return')).toBe('keyword.flow')
  })

  it('preserves StandardTokenType isolation for quoted placeholders and raw regex strings', () => {
    const source = [
      'fmt = "value=%s {0}"',
      'pat = r"^[a-z]+\\d{2,4}(?:foo|bar)$"',
      'ok = True is not None'
    ].join('\n')

    const tokenized = tokenizeDocument(source)

    // Placeholders inside regular strings stay string.escape (StandardTokenType.String = 2).
    expect(scopeAt(tokenized, 1, '%s')).toBe('string.escape')
    expect(toStandardTokenType(scopeAt(tokenized, 1, '%s') ?? '')).toBe(2)
    expect(scopeAt(tokenized, 1, '{0}')).toBe('string.escape')
    expect(toStandardTokenType(scopeAt(tokenized, 1, '{0}') ?? '')).toBe(2)

    // Regex operators inside r"..." stay regexp/string.escape (never StandardTokenType.Other = 0).
    expect(scopeAt(tokenized, 2, 'r"')).toBe('keyword')
    expect(scopeAt(tokenized, 2, '+')).toBe('string.escape')
    expect(toStandardTokenType(scopeAt(tokenized, 2, '+') ?? '')).toBe(2)
    expect(scopeAt(tokenized, 2, '|')).toBe('regexp')
    expect(toStandardTokenType(scopeAt(tokenized, 2, '|') ?? '')).toBe(3)
    expect(scopeAt(tokenized, 2, 'foo')).toBe('regexp')

    expect(scopeAt(tokenized, 3, 'True')).toBe('builtinConstant')
    expect(scopeAt(tokenized, 3, 'is')).toBe('keyword')
    expect(scopeAt(tokenized, 3, 'not')).toBe('keyword')
    expect(scopeAt(tokenized, 3, 'None')).toBe('builtinConstant')
  })
})
