import { describe, expect, it } from 'vitest'
import { readLayoutOwnerArgument } from '../../shared/workspace-layout/layout-owner-startup'
import {
  parseWindowBootstrapArguments,
  WINDOW_SURFACE_ARGUMENT_PREFIX
} from '../../shared/multi-window/window-descriptor-types'
import { buildSharedPreloadWindowArguments } from './shared-preload-window-arguments'

describe('buildSharedPreloadWindowArguments', () => {
  it('replaces dark-build main layout owner in-place with window override', () => {
    const args = buildSharedPreloadWindowArguments({
      buildLayoutOwner: 'main',
      layoutOwnerOverride: 'window',
      extraArguments: []
    })

    expect(readLayoutOwnerArgument(args)).toEqual({ owner: 'window', problem: null })
    expect(args.filter((arg) => arg.startsWith('--orca-layout-owner='))).toHaveLength(1)
  })

  it('deduplicates any layout-owner flag from extraArguments while preserving other flags', () => {
    const args = buildSharedPreloadWindowArguments({
      buildLayoutOwner: 'main',
      layoutOwnerOverride: 'window',
      extraArguments: ['--orca-layout-owner=main', '--orca-wsl-hosts-serve-only']
    })

    expect(args).toEqual(['--orca-layout-owner=window', '--orca-wsl-hosts-serve-only'])
    expect(readLayoutOwnerArgument(args)).toEqual({ owner: 'window', problem: null })
    expect(args.filter((arg) => arg.startsWith('--orca-layout-owner='))).toHaveLength(1)
  })

  it('emits main layout owner on dark builds without an override and omits it on standard builds', () => {
    const darkArgs = buildSharedPreloadWindowArguments({
      buildLayoutOwner: 'main',
      extraArguments: []
    })
    expect(readLayoutOwnerArgument(darkArgs)).toEqual({ owner: 'main', problem: null })
    expect(darkArgs.filter((arg) => arg.startsWith('--orca-layout-owner='))).toHaveLength(1)

    const standardArgs = buildSharedPreloadWindowArguments({
      buildLayoutOwner: undefined,
      extraArguments: ['--orca-wsl-hosts-serve-only']
    })
    expect(standardArgs).toEqual(['--orca-wsl-hosts-serve-only'])
    expect(standardArgs.filter((arg) => arg.startsWith('--orca-layout-owner='))).toHaveLength(0)
  })

  it('round-trips auxiliary and primary windowBootstrap snapshots through parseWindowBootstrapArguments', () => {
    const auxArgs = buildSharedPreloadWindowArguments({
      buildLayoutOwner: 'main',
      layoutOwnerOverride: 'window',
      windowBootstrap: {
        windowId: 'win_aux_right',
        role: 'auxiliary-workbench',
        slotKey: 'right-sidebar',
        surfaceKind: 'right-sidebar'
      },
      extraArguments: []
    })

    expect(parseWindowBootstrapArguments(auxArgs)).toEqual({
      windowId: 'win_aux_right',
      role: 'auxiliary-workbench',
      slotKey: 'right-sidebar',
      surfaceKind: 'right-sidebar'
    })

    const primaryArgs = buildSharedPreloadWindowArguments({
      windowBootstrap: {
        windowId: 'win_primary_1',
        role: 'primary',
        slotKey: 'primary',
        surfaceKind: null
      },
      extraArguments: []
    })

    expect(primaryArgs.some((arg) => arg.startsWith(WINDOW_SURFACE_ARGUMENT_PREFIX))).toBe(false)
    expect(parseWindowBootstrapArguments(primaryArgs)).toEqual({
      windowId: 'win_primary_1',
      role: 'primary',
      slotKey: 'primary',
      surfaceKind: null
    })
  })
})
