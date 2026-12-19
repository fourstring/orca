import { TokenMetadata } from 'monaco-editor/esm/vs/editor/common/encodedTokenAttributes.js'

const FONT_STYLE_ITALIC = 1
const FONT_STYLE_BOLD = 2
const FONT_STYLE_UNDERLINE = 4
const FONT_STYLE_STRIKETHROUGH = 8

// Structural modifiers appear early in most LSP legends and must not shadow semantic state modifiers like `readonly`.
const LOW_PRIORITY_MODIFIERS = new Set(['declaration', 'definition', 'defaultLibrary'])

export type TokenThemeTrieRule = {
  readonly metadata: number
}

export type TokenThemeTrieNode = {
  readonly _mainRule: TokenThemeTrieRule
  readonly _children: ReadonlyMap<string, TokenThemeTrieNode>
}

export type SemanticTokenStyleResult = {
  foreground: number
  italic?: boolean
  bold?: boolean
  underline?: boolean
  strikethrough?: boolean
}

function isStyledTrieNode(node: TokenThemeTrieNode, root: TokenThemeTrieNode): boolean {
  return node._mainRule.metadata !== root._mainRule.metadata || node._children.size === 0
}

function lookupExactTrieNode(root: TokenThemeTrieNode, token: string): TokenThemeTrieNode | null {
  let cursor: TokenThemeTrieNode = root
  for (const segment of token.split('.')) {
    if (!segment) {
      return null
    }
    const next = cursor._children.get(segment)
    if (!next) {
      return null
    }
    cursor = next
  }
  return cursor !== root && isStyledTrieNode(cursor, root) ? cursor : null
}

function lookupPrefixTrieNode(root: TokenThemeTrieNode, token: string): TokenThemeTrieNode | null {
  let cursor: TokenThemeTrieNode = root
  let matched: TokenThemeTrieNode | null = null
  for (const segment of token.split('.')) {
    if (!segment) {
      break
    }
    const next = cursor._children.get(segment)
    if (!next) {
      break
    }
    cursor = next
    if (isStyledTrieNode(cursor, root)) {
      matched = cursor
    }
  }
  return matched
}

function prioritizeModifiers(modifiers: readonly string[]): string[] {
  const high: string[] = []
  const defaultLib: string[] = []
  const structural: string[] = []
  for (const mod of modifiers) {
    if (!mod) {
      continue
    }
    if (mod === 'defaultLibrary') {
      defaultLib.push(mod)
    } else if (LOW_PRIORITY_MODIFIERS.has(mod)) {
      structural.push(mod)
    } else {
      high.push(mod)
    }
  }
  return [...high, ...defaultLib, ...structural]
}

function lookupPrimaryTypeNode(
  root: TokenThemeTrieNode,
  type: string,
  orderedModifiers: readonly string[],
  rawModifiers: readonly string[],
  modelLanguage: string
): TokenThemeTrieNode | null {
  if (rawModifiers.length > 0) {
    const joined = [type, ...rawModifiers].join('.')
    const exactJoined =
      (modelLanguage ? lookupExactTrieNode(root, `${joined}.${modelLanguage}`) : null) ??
      lookupExactTrieNode(root, joined)
    if (exactJoined) {
      return exactJoined
    }
    for (const mod of orderedModifiers) {
      const exactMod =
        (modelLanguage ? lookupExactTrieNode(root, `${type}.${mod}.${modelLanguage}`) : null) ??
        lookupExactTrieNode(root, `${type}.${mod}`)
      if (exactMod) {
        return exactMod
      }
    }
  }
  if (modelLanguage) {
    const langSpecific = lookupExactTrieNode(root, `${type}.${modelLanguage}`)
    if (langSpecific) {
      return langSpecific
    }
  }
  return lookupPrefixTrieNode(root, type)
}

/**
 * Resolves LSP semantic token styles against a Monaco standalone TokenTheme trie without falling
 * back to root `editor.foreground` (which overwrites lexical colors with plain text) and while
 * supporting unordered multi-modifier sets and standalone `*.modifier` font-style overlays.
 */
export function resolveStandaloneTokenStyleMetadata(
  root: TokenThemeTrieNode,
  type: string,
  modifiers: readonly string[],
  modelLanguage = ''
): SemanticTokenStyleResult | undefined {
  if (!type) {
    return undefined
  }
  const rootFg = TokenMetadata.getForeground(root._mainRule.metadata)
  const orderedModifiers = prioritizeModifiers(modifiers)
  const primaryNode = lookupPrimaryTypeNode(root, type, orderedModifiers, modifiers, modelLanguage)

  let extraFontStyle = 0
  let modifierForeground = 0
  for (const mod of orderedModifiers) {
    const modNode =
      (modelLanguage ? lookupExactTrieNode(root, `*.${mod}.${modelLanguage}`) : null) ??
      lookupExactTrieNode(root, `*.${mod}`)
    if (!modNode) {
      continue
    }
    const modMeta = modNode._mainRule.metadata
    extraFontStyle |= TokenMetadata.getFontStyle(modMeta)
    const modFg = TokenMetadata.getForeground(modMeta)
    if (modifierForeground === 0 && modFg !== rootFg) {
      modifierForeground = modFg
    }
  }

  if (!primaryNode && extraFontStyle === 0 && modifierForeground === 0) {
    return undefined
  }
  if (primaryNode) {
    const primaryMeta = primaryNode._mainRule.metadata
    const foreground = TokenMetadata.getForeground(primaryMeta)
    const fontStyle = TokenMetadata.getFontStyle(primaryMeta) | extraFontStyle
    return {
      foreground,
      italic: Boolean(fontStyle & FONT_STYLE_ITALIC),
      bold: Boolean(fontStyle & FONT_STYLE_BOLD),
      underline: Boolean(fontStyle & FONT_STYLE_UNDERLINE),
      strikethrough: Boolean(fontStyle & FONT_STYLE_STRIKETHROUGH)
    }
  }
  return {
    foreground: modifierForeground,
    ...(extraFontStyle & FONT_STYLE_ITALIC ? { italic: true } : {}),
    ...(extraFontStyle & FONT_STYLE_BOLD ? { bold: true } : {}),
    ...(extraFontStyle & FONT_STYLE_UNDERLINE ? { underline: true } : {}),
    ...(extraFontStyle & FONT_STYLE_STRIKETHROUGH ? { strikethrough: true } : {})
  }
}
