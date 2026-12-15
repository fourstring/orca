import type * as Monaco from 'monaco-editor'
import type { LanguageRegistration } from 'shiki/core'
import { createTextMateTokensProvider } from './textmate-token-provider'

export const PYTHON_LANGUAGE_ID = 'python'
export const PYTHON_SCOPE_NAME = 'source.python'

// Ordered most-specific first; maps MagicPython's TextMate scopes to canonical Monaco/Orca tokens
// so built-in (Dark+/Light+/HC), Match Terminal, and VS Code plugin themes all stay harmonized
// and Monaco's StandardTokenType keeps comments/strings/regexes isolated from code brackets.
const PYTHON_SCOPE_RULES: readonly (readonly [string, string])[] = [
  ['invalid', 'invalid'],
  ['comment', 'comment'],
  ['keyword.codetag', 'comment'],
  ['constant.character.escape', 'string.escape'],
  ['string.interpolated', 'string'],
  ['string.quoted', 'string'],
  ['string', 'string'],
  ['constant.numeric.hex', 'number.hex'],
  ['constant.numeric', 'number'],
  ['constant.language', 'builtinConstant'],
  ['constant.other.ellipsis', 'builtinConstant'],
  ['constant.other.caps', 'variable.readonly'],
  ['constant', 'constant'],
  ['keyword.control', 'keyword.flow'],
  ['keyword.operator.logical', 'keyword'],
  ['keyword.operator', 'operator'],
  ['keyword.illegal', 'invalid'],
  ['keyword', 'keyword'],
  ['storage', 'keyword'],
  ['entity.name.function.decorator', 'decorator'],
  ['entity.name.function', 'function'],
  ['support.function', 'function'],
  ['meta.function-call.generic', 'function'],
  ['entity.name.type', 'type'],
  ['entity.other.inherited-class', 'type'],
  ['support.type', 'type'],
  ['variable.language.special.self', 'selfParameter'],
  ['variable.parameter.function.language.special.self', 'selfParameter'],
  ['variable.language.special.cls', 'clsParameter'],
  ['variable.parameter.function.language.special.cls', 'clsParameter'],
  ['variable.language', 'variable.predefined'],
  ['variable.parameter', 'variable.parameter'],
  ['support.variable', 'variable'],
  ['variable', 'variable']
]

function matchesScopePrefix(scope: string, prefix: string): boolean {
  return scope === prefix || scope.startsWith(`${prefix}.`)
}

function mapRegexpScope(scope: string): string {
  if (scope === 'comment.regexp' || scope.startsWith('comment.')) {
    return 'comment'
  }
  if (
    scope === 'constant.character.escape.regexp' ||
    scope === 'constant.character.unicode.regexp' ||
    scope === 'keyword.operator.quantifier.regexp'
  ) {
    return 'string.escape'
  }
  return 'regexp'
}

/** Maps a MagicPython TextMate scope stack to a Monaco token name. */
export function mapPythonTextMateScopes(scopes: readonly string[]): string {
  const inQuotedString = scopes.some((scope) => matchesScopePrefix(scope, 'string.quoted'))
  let sawPunctuation = false

  for (let index = scopes.length - 1; index >= 0; index -= 1) {
    const scope = scopes[index] ?? ''
    if (!scope || scope === PYTHON_SCOPE_NAME) {
      continue
    }
    if (scope.startsWith('punctuation.')) {
      sawPunctuation = true
      continue
    }
    if (matchesScopePrefix(scope, 'storage.type.string')) {
      return 'keyword'
    }
    if (scope.endsWith('.regexp') || matchesScopePrefix(scope, 'string.regexp')) {
      return mapRegexpScope(scope)
    }
    if (matchesScopePrefix(scope, 'constant.character.format.placeholder')) {
      // Keep `%s`/`{0}` inside quoted strings as string.escape, but leave f-string `{`/`}` as non-string for bracket matching.
      return inQuotedString ? 'string.escape' : 'keyword'
    }
    for (const [prefix, token] of PYTHON_SCOPE_RULES) {
      if (matchesScopePrefix(scope, prefix)) {
        return token
      }
    }
  }

  return sawPunctuation ? 'delimiter' : ''
}

export async function loadPythonTextMateGrammar(): Promise<LanguageRegistration> {
  const { default: grammars } = await import('shiki/langs/python.mjs')
  const grammar = grammars[0]
  if (!grammar) {
    throw new Error('Shiki python grammar bundle is empty')
  }
  return grammar
}

export async function createPythonTokensProvider(): Promise<Monaco.languages.TokensProvider> {
  return createTextMateTokensProvider({
    loadGrammar: loadPythonTextMateGrammar,
    mapTokenScopes: mapPythonTextMateScopes
  })
}
