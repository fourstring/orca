import type * as Monaco from 'monaco-editor'

type ThemeBase = 'light' | 'dark'
type ThemeRule = Monaco.editor.ITokenThemeRule
type MonacoThemeDefiner = { editor: Pick<typeof Monaco.editor, 'defineTheme'> }

type SemanticPalette = {
  comment: string
  string: string
  escape: string
  regexp: string
  number: string
  keyword: string
  control: string
  type: string
  fn: string
  macro: string
  variable: string
  readonly: string
  languageVar: string
  operator: string
  labelToken: string
}

// VS Code Dark+ / Light+ semantic syntax palettes (matching Orca's Shiki chat & markdown themes).
const BUILT_IN_PALETTES: Record<ThemeBase, SemanticPalette> = {
  dark: {
    comment: '#6a9955',
    string: '#ce9178',
    escape: '#d7ba7d',
    regexp: '#d16969',
    number: '#b5cea8',
    keyword: '#569cd6',
    control: '#c586c0',
    type: '#4ec9b0',
    fn: '#dcdcaa',
    macro: '#569cd6',
    variable: '#9cdcfe',
    readonly: '#4fc1ff',
    languageVar: '#569cd6',
    operator: '#d4d4d4',
    labelToken: '#c8c8c8'
  },
  light: {
    comment: '#008000',
    string: '#a31515',
    escape: '#ee0000',
    regexp: '#811f3f',
    number: '#098658',
    keyword: '#0000ff',
    control: '#af00db',
    type: '#267f99',
    fn: '#795e26',
    macro: '#0000ff',
    variable: '#001080',
    readonly: '#0070c1',
    languageVar: '#0000ff',
    operator: '#000000',
    labelToken: '#000000'
  }
}

const HIGH_CONTRAST_PALETTES: Record<ThemeBase, SemanticPalette> = {
  dark: {
    comment: '#7ca668',
    string: '#ce9178',
    escape: '#d7ba7d',
    regexp: '#d16969',
    number: '#b5cea8',
    keyword: '#569cd6',
    control: '#c586c0',
    type: '#4ec9b0',
    fn: '#dcdcaa',
    macro: '#569cd6',
    variable: '#9cdcfe',
    readonly: '#4fc1ff',
    languageVar: '#569cd6',
    operator: '#d4d4d4',
    labelToken: '#ffffff'
  },
  light: {
    comment: '#008000',
    string: '#a31515',
    escape: '#b5200d',
    regexp: '#811f3f',
    number: '#098658',
    keyword: '#0000ff',
    control: '#af00db',
    type: '#185e73',
    fn: '#5e4516',
    macro: '#0000ff',
    variable: '#001080',
    readonly: '#005a9e',
    languageVar: '#0000ff',
    operator: '#292929',
    labelToken: '#292929'
  }
}

function rulesFromPalette(palette: SemanticPalette): ThemeRule[] {
  const colored = (
    tokens: readonly string[],
    foreground: string,
    fontStyle?: string
  ): ThemeRule[] =>
    tokens.map((token) => ({
      token,
      foreground,
      ...(fontStyle ? { fontStyle } : {})
    }))

  return [
    ...colored(['comment'], palette.comment),
    ...colored(['string', 'character'], palette.string),
    ...colored(
      ['string.escape', 'escapeSequence', 'escapedCharacter', 'formatSpecifier'],
      palette.escape
    ),
    ...colored(['regexp'], palette.regexp),
    ...colored(['number', 'number.hex'], palette.number),
    ...colored(['keyword', 'modifier', 'builtinConstant', 'boolean', 'lifetime'], palette.keyword),
    ...colored(['keyword.flow'], palette.control),
    ...colored(
      [
        'namespace',
        'module',
        'type',
        'class',
        'enum',
        'interface',
        'struct',
        'typeParameter',
        'typeAlias',
        'builtinType',
        'union',
        'concept',
        'derive',
        'selfTypeKeyword'
      ],
      palette.type
    ),
    ...colored(
      [
        'function',
        'method',
        'magicFunction',
        'magicMethod',
        'decorator',
        'attribute',
        'builtinAttribute',
        'annotation'
      ],
      palette.fn
    ),
    ...colored(['macro'], palette.macro),
    ...colored(
      [
        'variable',
        'parameter',
        'property',
        'classAttribute',
        'event',
        'variable.parameter',
        'key',
        'attribute.name'
      ],
      palette.variable
    ),
    ...colored(
      ['variable.readonly', 'property.readonly', 'enumMember', 'constParameter'],
      palette.readonly
    ),
    ...colored(
      ['selfParameter', 'clsParameter', 'selfKeyword', 'variable.predefined'],
      palette.languageVar
    ),
    ...colored(['operator', 'arithmetic', 'bitwise', 'comparison', 'logical'], palette.operator),
    ...colored(['label'], palette.labelToken),
    { token: '*.deprecated', fontStyle: 'strikethrough' },
    { token: '*.documentation', fontStyle: 'italic' }
  ]
}

const cachedBuiltInRules: Record<ThemeBase, readonly ThemeRule[]> = {
  dark: rulesFromPalette(BUILT_IN_PALETTES.dark),
  light: rulesFromPalette(BUILT_IN_PALETTES.light)
}

const cachedHighContrastRules: Record<ThemeBase, readonly ThemeRule[]> = {
  dark: rulesFromPalette(HIGH_CONTRAST_PALETTES.dark),
  light: rulesFromPalette(HIGH_CONTRAST_PALETTES.light)
}

export function builtInSemanticTokenRules(base: ThemeBase): ThemeRule[] {
  return cachedBuiltInRules[base].map((rule) => ({ ...rule }))
}

/**
 * Redefines Monaco's built-in themes with full VS Code Dark+ / Light+ semantic token rules,
 * preserving optional Markdown rules when loaded later.
 */
export function defineBuiltInMonacoThemes(
  monaco: MonacoThemeDefiner,
  extraRules?: {
    dark?: readonly ThemeRule[]
    light?: readonly ThemeRule[]
  }
): void {
  monaco.editor.defineTheme('vs-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [...cachedBuiltInRules.dark, ...(extraRules?.dark ?? [])],
    colors: {}
  })
  monaco.editor.defineTheme('vs', {
    base: 'vs',
    inherit: true,
    rules: [...cachedBuiltInRules.light, ...(extraRules?.light ?? [])],
    colors: {}
  })
  monaco.editor.defineTheme('hc-black', {
    base: 'hc-black',
    inherit: true,
    rules: [...cachedHighContrastRules.dark],
    colors: {}
  })
  monaco.editor.defineTheme('hc-light', {
    base: 'hc-light',
    inherit: true,
    rules: [...cachedHighContrastRules.light],
    colors: {}
  })
}

/**
 * Fills semantic token rules omitted by a plugin or terminal theme with contrast-checked built-in
 * Dark+ / Light+ rules, since Monaco's `inherit: true` only reads static stock `vs` / `vs-dark`.
 */
export function withBuiltInSemanticTokenFallback(
  base: ThemeBase,
  ownRules: readonly ThemeRule[],
  checkColor: (value: string) => string | null
): ThemeRule[] {
  const ownForeground = new Set(ownRules.filter((r) => r.foreground).map((r) => r.token))
  const ownFontStyle = new Set(
    ownRules.filter((r) => r.fontStyle !== undefined).map((r) => r.token)
  )
  const fallback: ThemeRule[] = []
  for (const rule of cachedBuiltInRules[base]) {
    const foreground =
      rule.foreground && !ownForeground.has(rule.token)
        ? (checkColor(rule.foreground) ?? undefined)
        : undefined
    const fontStyle =
      rule.fontStyle !== undefined && !ownFontStyle.has(rule.token) ? rule.fontStyle : undefined
    if (foreground !== undefined || fontStyle !== undefined) {
      fallback.push({
        token: rule.token,
        ...(foreground !== undefined ? { foreground } : {}),
        ...(fontStyle !== undefined ? { fontStyle } : {})
      })
    }
  }
  return [...fallback, ...ownRules]
}
