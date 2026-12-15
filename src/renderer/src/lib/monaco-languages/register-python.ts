import type * as Monaco from 'monaco-editor'

type MonacoModule = Pick<typeof Monaco, 'languages'>

export const PYTHON_LANGUAGE_ID = 'python'

/** VS Code's MagicPython TextMate grammar, replacing Monaco's built-in Python Monarch tokenizer. */
export function registerPythonLanguage(monaco: MonacoModule): void {
  // A later factory replaces the Monarch factory registered by Monaco's python contribution.
  monaco.languages.registerTokensProviderFactory(PYTHON_LANGUAGE_ID, {
    // Monaco caches this result, so a TextMate load failure falls back to the built-in Monarch tokenizer.
    create: () =>
      import('./python-textmate-tokens')
        .then(({ createPythonTokensProvider }) => createPythonTokensProvider())
        .catch(async (error: unknown) => {
          console.warn('[python] TextMate highlighting failed to load; using Monarch', error)
          const { language } = await import('monaco-editor/esm/vs/basic-languages/python/python.js')
          return language
        })
  })
}
