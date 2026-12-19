import { StandaloneServices } from 'monaco-editor/esm/vs/editor/standalone/browser/standaloneServices.js'
import { IStandaloneThemeService } from 'monaco-editor/esm/vs/editor/standalone/common/standaloneTheme.js'
import { IConfigurationService } from 'monaco-editor/esm/vs/platform/configuration/common/configuration.js'
import {
  resolveStandaloneTokenStyleMetadata,
  type SemanticTokenStyleResult,
  type TokenThemeTrieNode
} from './monaco-semantic-token-resolver'

type StandaloneThemeLike = {
  readonly tokenTheme?: { readonly _root?: TokenThemeTrieNode }
  getTokenStyleMetadata?: (
    type: string,
    modifiers: readonly string[],
    modelLanguage: string
  ) => SemanticTokenStyleResult | undefined
  __orcaSemanticTokenStylingInstalled?: true
}

function isTokenThemeTrieRoot(value: unknown): value is TokenThemeTrieNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    '_mainRule' in value &&
    '_children' in value &&
    value._children instanceof Map
  )
}

function enableGlobalSemanticHighlighting(): void {
  try {
    const configService = StandaloneServices.get(IConfigurationService)
    if (
      typeof configService === 'object' &&
      configService !== null &&
      'updateValues' in configService &&
      typeof configService.updateValues === 'function'
    ) {
      configService.updateValues([['editor.semanticHighlighting.enabled', true]])
    }
  } catch {
    // Keep editor-level PLUGIN_SYNTAX_EDITOR_OPTIONS as fallback if Monaco service lookup changes.
  }
}

function isStandaloneThemeLike(value: unknown): value is StandaloneThemeLike {
  return typeof value === 'object' && value !== null
}

export function installMonacoSemanticTokenStyling(): void {
  enableGlobalSemanticHighlighting()
  try {
    const themeService = StandaloneServices.get(IStandaloneThemeService)
    if (
      typeof themeService !== 'object' ||
      themeService === null ||
      !('getColorTheme' in themeService) ||
      typeof themeService.getColorTheme !== 'function'
    ) {
      return
    }
    const activeTheme: unknown = themeService.getColorTheme()
    if (typeof activeTheme !== 'object' || activeTheme === null) {
      return
    }
    const prototype: unknown = Object.getPrototypeOf(activeTheme)
    if (
      !isStandaloneThemeLike(prototype) ||
      prototype.__orcaSemanticTokenStylingInstalled ||
      typeof prototype.getTokenStyleMetadata !== 'function'
    ) {
      return
    }
    const original = prototype.getTokenStyleMetadata
    prototype.getTokenStyleMetadata = function getEnhancedTokenStyleMetadata(
      this: StandaloneThemeLike,
      type: string,
      modifiers: readonly string[],
      modelLanguage: string
    ): SemanticTokenStyleResult | undefined {
      const root = this.tokenTheme?._root
      if (!isTokenThemeTrieRoot(root)) {
        return original.call(this, type, modifiers, modelLanguage)
      }
      return resolveStandaloneTokenStyleMetadata(root, type, modifiers, modelLanguage)
    }
    prototype.__orcaSemanticTokenStylingInstalled = true
  } catch {
    // Private Monaco internals may change across major versions; leave built-in matching intact.
  }
}
