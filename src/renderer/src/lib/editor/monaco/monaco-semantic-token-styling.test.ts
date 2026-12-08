import { describe, expect, it } from 'vitest'
import { TokenTheme } from 'monaco-editor/esm/vs/editor/common/languages/supports/tokenization.js'
import { synthesizeTerminalAppTheme } from '@/app-shell/appearance/terminal-app-theme'
import { parseTerminalColor } from '../../../../../shared/terminal-themes/terminal-title-contrast'
import { builtInSemanticTokenRules } from '../appearance/built-in-monaco-semantic-themes'
import { derivePluginMonacoTheme } from '../appearance/plugin-monaco-theme'
import { resolveStandaloneTokenStyleMetadata } from './monaco-semantic-token-resolver'

function colorHexOf(tokenTheme: TokenTheme, colorId: number): string | null {
  if (colorId === 0) {
    return null
  }
  const color = tokenTheme.getColorMap()[colorId]
  return color ? String(color).toLowerCase() : null
}

function buildTokenTheme(
  rules: readonly { token: string; foreground?: string; fontStyle?: string }[],
  defaultFg = '#d4d4d4',
  defaultBg = '#1e1e1e'
): TokenTheme {
  return TokenTheme.createFromRawTokenTheme(
    [{ token: '', foreground: defaultFg, background: defaultBg }, ...rules],
    []
  )
}

describe('Monaco standalone semantic token styling & Orca theme derivation', () => {
  it('resolves built-in Dark+ / Light+ LSP semantic tokens, unordered modifiers, and leaves unknown tokens unstyled', () => {
    const darkTheme = buildTokenTheme(builtInSemanticTokenRules('dark'))
    const darkRoot = darkTheme._root

    const fgOf = (type: string, modifiers: readonly string[] = [], lang = 'python') => {
      const style = resolveStandaloneTokenStyleMetadata(darkRoot, type, modifiers, lang)
      return style ? { ...style, hex: colorHexOf(darkTheme, style.foreground) } : undefined
    }

    expect(fgOf('class')).toMatchObject({ hex: '#4ec9b0' })
    expect(fgOf('namespace')).toMatchObject({ hex: '#4ec9b0' })
    expect(fgOf('module')).toMatchObject({ hex: '#4ec9b0' })
    expect(fgOf('function')).toMatchObject({ hex: '#dcdcaa' })
    expect(fgOf('method')).toMatchObject({ hex: '#dcdcaa' })
    expect(fgOf('decorator')).toMatchObject({ hex: '#dcdcaa' })
    expect(fgOf('parameter')).toMatchObject({ hex: '#9cdcfe' })
    expect(fgOf('property')).toMatchObject({ hex: '#9cdcfe' })
    expect(fgOf('selfParameter')).toMatchObject({ hex: '#569cd6' })
    expect(fgOf('variable')).toMatchObject({ hex: '#9cdcfe' })
    // Unordered multi-modifier sets: `declaration` before `readonly` must still hit `variable.readonly`.
    expect(fgOf('variable', ['declaration', 'readonly'])).toMatchObject({ hex: '#4fc1ff' })
    // Deprecated overlay adds strikethrough without overwriting the symbol's semantic foreground.
    expect(fgOf('function', ['declaration', 'deprecated'])).toMatchObject({
      hex: '#dcdcaa',
      strikethrough: true
    })
    // Unknown semantic token types must yield undefined (NO_STYLING) instead of overwriting Monarch with default white.
    expect(fgOf('unknownThirdPartyToken')).toBeUndefined()
    // Unknown token with deprecated modifier keeps underlying lexical foreground (0) and adds strikethrough.
    expect(fgOf('unknownThirdPartyToken', ['deprecated'])).toEqual({
      foreground: 0,
      hex: null,
      strikethrough: true
    })

    const lightTheme = buildTokenTheme(builtInSemanticTokenRules('light'), '#000000', '#fffffe')
    const lightRoot = lightTheme._root
    const lightFn = resolveStandaloneTokenStyleMetadata(lightRoot, 'function', [], 'python')
    const lightClass = resolveStandaloneTokenStyleMetadata(lightRoot, 'class', [], 'python')
    expect(lightFn && colorHexOf(lightTheme, lightFn.foreground)).toBe('#795e26')
    expect(lightClass && colorHexOf(lightTheme, lightClass.foreground)).toBe('#267f99')
  })

  it('derives complete LSP semantic colors from Orca Match Terminal and plugin themes with safe fallback', () => {
    const tokyoNight = synthesizeTerminalAppTheme(
      {
        theme: 'dark',
        terminalThemeDark: 'Tokyo Night',
        terminalThemeLight: 'Builtin Tango Light',
        terminalUseSeparateLightTheme: false,
        terminalCustomThemes: [],
        terminalPluginPalettes: [],
        pluginSystemEnabled: false,
        disabledPlugins: [],
        terminalColorOverrides: {},
        terminalColorOverridesLight: {}
      },
      true,
      parseTerminalColor
    )
    expect(tokyoNight).not.toBeNull()

    const monacoTokyo = derivePluginMonacoTheme({
      base: tokyoNight!.base,
      read: (token) => tokyoNight!.tokens[token] ?? '',
      painted: tokyoNight!.tokens,
      probe: parseTerminalColor,
      tokenColors: tokyoNight!.tokenColors
    })
    expect(monacoTokyo).not.toBeNull()

    const tokyoTokenTheme = buildTokenTheme(
      monacoTokyo!.data.rules,
      monacoTokyo!.data.colors['editor.foreground'],
      monacoTokyo!.data.colors['editor.background']
    )
    const tokyoRoot = tokyoTokenTheme._root
    const tokyoHex = (type: string, modifiers: readonly string[] = []) => {
      const style = resolveStandaloneTokenStyleMetadata(tokyoRoot, type, modifiers, 'python')
      return style ? { ...style, hex: colorHexOf(tokyoTokenTheme, style.foreground) } : undefined
    }

    // Tokyo Night ANSI palette: blue=#7aa2f7, yellow=#e0af68, magenta=#bb9af7, cyan=#7dcfff, red=#f7768e.
    expect(tokyoHex('function')).toMatchObject({ hex: '#7aa2f7' })
    expect(tokyoHex('method')).toMatchObject({ hex: '#7aa2f7' })
    expect(tokyoHex('class')).toMatchObject({ hex: '#e0af68' })
    expect(tokyoHex('namespace')).toMatchObject({ hex: '#e0af68' })
    expect(tokyoHex('decorator')).toMatchObject({ hex: '#bb9af7' })
    expect(tokyoHex('property')).toMatchObject({ hex: '#7dcfff' })
    expect(tokyoHex('variable', ['definition', 'readonly'])).toMatchObject({ hex: '#7dcfff' })
    expect(tokyoHex('parameter')).toMatchObject({ hex: '#f7768e', italic: true })
    expect(tokyoHex('selfParameter')).toMatchObject({ hex: '#f7768e' })
    // Comments are lifted above 3:1 contrast instead of being dropped to stock vs-dark green.
    expect(tokyoHex('comment')?.hex).not.toBe('#608b4e')
    expect(tokyoHex('comment')).toMatchObject({ italic: true })

    // A UI-only plugin theme (no tokenColors) still gets complete semantic token fallback rules.
    const uiOnlyMonaco = derivePluginMonacoTheme({
      base: 'dark',
      read: (token) =>
        ({
          '--background': '#161822',
          '--editor-surface': '#161822',
          '--foreground': '#e6eaf2'
        })[token] ?? '',
      painted: { '--background': '#161822', '--foreground': '#e6eaf2' },
      probe: parseTerminalColor
    })
    expect(uiOnlyMonaco).not.toBeNull()
    const uiOnlyTheme = buildTokenTheme(
      uiOnlyMonaco!.data.rules,
      uiOnlyMonaco!.data.colors['editor.foreground'],
      uiOnlyMonaco!.data.colors['editor.background']
    )
    const uiOnlyClass = resolveStandaloneTokenStyleMetadata(
      uiOnlyTheme._root,
      'class',
      [],
      'typescript'
    )
    const uiOnlyFn = resolveStandaloneTokenStyleMetadata(
      uiOnlyTheme._root,
      'function',
      ['declaration', 'deprecated'],
      'typescript'
    )
    expect(uiOnlyClass && colorHexOf(uiOnlyTheme, uiOnlyClass.foreground)).toBe('#4ec9b0')
    expect(uiOnlyFn && colorHexOf(uiOnlyTheme, uiOnlyFn.foreground)).toBe('#dcdcaa')
    expect(uiOnlyFn?.strikethrough).toBe(true)
  })
})
