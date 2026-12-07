import { ORCA_LAYOUT_OWNER_IS_MAIN } from '../../shared/workspace-layout/layout-owner-switch'
import { formatLayoutOwnerArgument } from '../../shared/workspace-layout/layout-owner-startup'
import {
  WINDOW_ID_ARGUMENT_PREFIX,
  WINDOW_ROLE_ARGUMENT_PREFIX,
  WINDOW_SLOT_ARGUMENT_PREFIX,
  WINDOW_SURFACE_ARGUMENT_PREFIX,
  type WindowBootstrapSnapshot
} from '../../shared/multi-window/window-descriptor-types'
import { wslHostsWindowArguments } from '../wsl/host-lifecycle/wsl-host-gate'

/** Substituted by the dark builds (config/dark-build-switches.cjs); undeclared elsewhere. */
declare const ORCA_LAYOUT_OWNER: 'window' | 'main' | undefined

const LAYOUT_OWNER_ARGUMENT_PREFIX = '--orca-layout-owner='

const WINDOW_BOOTSTRAP_ARGUMENT_PREFIXES = [
  WINDOW_ROLE_ARGUMENT_PREFIX,
  WINDOW_ID_ARGUMENT_PREFIX,
  WINDOW_SLOT_ARGUMENT_PREFIX,
  WINDOW_SURFACE_ARGUMENT_PREFIX
] as const

export type SharedPreloadWindowArgumentsOptions = {
  layoutOwnerOverride?: 'window' | 'main'
  windowBootstrap?: WindowBootstrapSnapshot
  buildLayoutOwner?: 'window' | 'main' | undefined
  extraArguments?: readonly string[]
}

export function buildSharedPreloadWindowArguments(
  options: SharedPreloadWindowArgumentsOptions = {}
): string[] {
  const resolvedLayoutOwner =
    options.layoutOwnerOverride ?? (options.buildLayoutOwner === 'main' ? 'main' : undefined)
  const args: string[] = []
  if (resolvedLayoutOwner !== undefined) {
    args.push(formatLayoutOwnerArgument(resolvedLayoutOwner))
  }
  if (options.windowBootstrap !== undefined) {
    args.push(
      `${WINDOW_ROLE_ARGUMENT_PREFIX}${options.windowBootstrap.role}`,
      `${WINDOW_ID_ARGUMENT_PREFIX}${options.windowBootstrap.windowId}`,
      `${WINDOW_SLOT_ARGUMENT_PREFIX}${options.windowBootstrap.slotKey}`
    )
    if (options.windowBootstrap.surfaceKind !== null) {
      args.push(`${WINDOW_SURFACE_ARGUMENT_PREFIX}${options.windowBootstrap.surfaceKind}`)
    }
  }
  for (const arg of options.extraArguments ?? []) {
    if (resolvedLayoutOwner !== undefined && arg.startsWith(LAYOUT_OWNER_ARGUMENT_PREFIX)) {
      continue
    }
    if (
      options.windowBootstrap !== undefined &&
      WINDOW_BOOTSTRAP_ARGUMENT_PREFIXES.some((prefix) => arg.startsWith(prefix))
    ) {
      continue
    }
    args.push(arg)
  }
  return args
}

/** Argv every window on the shared preload needs from birth; the sandboxed renderer can read neither env nor disk. */
export function sharedPreloadWindowArguments(
  options?: Omit<SharedPreloadWindowArgumentsOptions, 'buildLayoutOwner'>
): string[] {
  // oxlint-disable-next-line unicorn/no-typeof-undefined -- undeclared outside dark builds; a bare read throws.
  const buildLayoutOwner = typeof ORCA_LAYOUT_OWNER !== 'undefined' ? ORCA_LAYOUT_OWNER : undefined
  const layoutOwnerOverride =
    options?.layoutOwnerOverride ??
    (buildLayoutOwner === 'main' ? (ORCA_LAYOUT_OWNER_IS_MAIN ? 'main' : 'window') : undefined)
  return buildSharedPreloadWindowArguments({
    ...options,
    buildLayoutOwner,
    layoutOwnerOverride,
    extraArguments: [...wslHostsWindowArguments(), ...(options?.extraArguments ?? [])]
  })
}
