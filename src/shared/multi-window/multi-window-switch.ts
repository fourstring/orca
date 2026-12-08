/** Substituted by the dark builds (config/dark-build-switches.cjs); undeclared elsewhere. */
declare const ORCA_MULTI_WINDOW: 'off' | 'main' | undefined

export function isMultiWindowBuildEnabled(flagValue?: string): boolean {
  return flagValue === 'main'
}

export const ORCA_MULTI_WINDOW_ENABLED: boolean =
  // Read the define here, not through a helper: the bundler folds only a direct check on the local constant,
  // so switch-off builds drop every branch on this switch.
  // oxlint-disable-next-line unicorn/no-typeof-undefined -- undeclared outside dark builds; a bare read throws.
  typeof ORCA_MULTI_WINDOW !== 'undefined' && ORCA_MULTI_WINDOW === 'main'

export const ORCA_MULTI_WINDOW_DISABLED_AT_BUILD: boolean =
  // True only when darkBuildDefines compiled this bundle with ORCA_MULTI_WINDOW !== 'main'; false in vitest.
  // oxlint-disable-next-line unicorn/no-typeof-undefined -- undeclared in unbundled unit tests.
  typeof ORCA_MULTI_WINDOW !== 'undefined' && ORCA_MULTI_WINDOW !== 'main'
