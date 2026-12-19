import type { ITheme } from '@xterm/xterm'
import { mix, readableOn, rgbaToHex, type Rgba } from '../../../../shared/color/rgba-contrast'
import type { PluginThemeTokenColorRule } from '../../../../shared/plugins/artifacts/plugin-theme-artifact'
import { MIN_SYNTAX_CONTRAST } from '../../lib/editor/appearance/plugin-monaco-theme'

// Full TextMate scope coverage derived from the terminal's 16 ANSI colors so Monarch and LSP
// semantic highlighting stay harmonized with whichever terminal palette the user chose.
type TerminalSyntaxRuleSpec = {
  readonly keys: readonly (keyof ITheme)[]
  readonly scope: readonly string[]
  readonly fontStyle?: 'italic' | 'bold'
  readonly liftContrast?: boolean
}

const TERMINAL_SYNTAX_RULES: readonly TerminalSyntaxRuleSpec[] = [
  {
    keys: ['brightBlack'],
    scope: ['comment'],
    fontStyle: 'italic',
    liftContrast: true
  },
  {
    keys: ['green'],
    scope: ['string']
  },
  {
    keys: ['brightCyan', 'cyan'],
    scope: ['string.regexp', 'constant.regexp', 'constant.character.escape']
  },
  {
    keys: ['magenta'],
    scope: ['keyword', 'storage', 'storage.type', 'storage.modifier']
  },
  {
    keys: ['brightMagenta', 'magenta'],
    scope: ['keyword.control', 'meta.decorator', 'entity.name.decorator']
  },
  {
    keys: ['cyan'],
    scope: [
      'constant.numeric',
      'constant.language',
      'constant',
      'variable.other.constant',
      'variable.other.enummember',
      'keyword.operator'
    ]
  },
  {
    keys: ['blue'],
    scope: [
      'entity.name.function',
      'entity.name.function.member',
      'support.function',
      'entity.name.function.preprocessor',
      'meta.preprocessor'
    ]
  },
  {
    keys: ['yellow'],
    scope: [
      'entity.name.type',
      'entity.name.class',
      'entity.name.namespace',
      'support.type',
      'support.class',
      'entity.other.inherited-class'
    ]
  },
  {
    keys: ['brightCyan', 'cyan'],
    scope: [
      'variable.other.property',
      'support.type.property-name',
      'meta.object-literal.key',
      'entity.other.attribute-name'
    ]
  },
  {
    keys: ['brightRed', 'red'],
    scope: ['variable.parameter'],
    fontStyle: 'italic'
  },
  {
    keys: ['red'],
    scope: ['entity.name.tag', 'variable.language', 'invalid']
  }
]

export function deriveTerminalSyntaxTokenColors(input: {
  ansi: (key: keyof ITheme) => Rgba | null
  background: Rgba
  text: Rgba
  mutedText: Rgba
  light: boolean
}): PluginThemeTokenColorRule[] {
  const { ansi, background, text, mutedText, light } = input
  const variableTintSource = ansi('cyan') ?? ansi('blue') ?? text
  const variableColor = readableOn(
    mix(text, variableTintSource, 74),
    [background],
    light,
    MIN_SYNTAX_CONTRAST
  )
  return [
    ...TERMINAL_SYNTAX_RULES.flatMap((spec): PluginThemeTokenColorRule[] => {
      const raw = spec.keys.map((key) => ansi(key)).find(Boolean)
      const resolved = raw
        ? spec.liftContrast
          ? readableOn(raw, [background], light, MIN_SYNTAX_CONTRAST)
          : raw
        : spec.liftContrast
          ? mutedText
          : null
      if (!resolved) {
        return []
      }
      return [
        {
          scope: [...spec.scope],
          settings: {
            foreground: rgbaToHex(resolved),
            ...(spec.fontStyle ? { fontStyle: spec.fontStyle } : {})
          }
        }
      ]
    }),
    {
      scope: ['variable', 'variable.other.readwrite'],
      settings: { foreground: rgbaToHex(variableColor) }
    }
  ]
}
