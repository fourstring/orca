import { describe, expect, it } from 'vitest'
import {
  normalizeAuxiliaryWindowChromeState,
  normalizeAuxiliaryWindowsMap,
  normalizeAuxiliaryWorkspaceBinding,
  normalizeWindowBoundsRect
} from './auxiliary-window-ui-normalization'

describe('auxiliary-window-ui-normalization', () => {
  it('sanitizes malformed windowBounds, malformed workspaceBinding, and invalid rightSidebarTab to safe fallbacks', () => {
    const normalized = normalizeAuxiliaryWindowChromeState({
      windowBounds: { x: Number.NaN, y: 0, width: -50, height: 400 },
      workspaceBinding: { mode: 'pin', worktreeId: '' },
      rightSidebarTab: 'non-existent-tab'
    })

    expect(normalized).toEqual({
      windowBounds: null,
      workspaceBinding: { mode: 'follow' },
      rightSidebarTab: 'explorer'
    })
  })

  it('preserves valid bounds, pin binding with executionHostId, and plugin panel tabs', () => {
    expect(normalizeWindowBoundsRect({ x: 100, y: 80, width: 1240, height: 860 })).toEqual({
      x: 100,
      y: 80,
      width: 1240,
      height: 860
    })

    expect(
      normalizeAuxiliaryWorkspaceBinding({
        mode: 'pin',
        worktreeId: 'wt-1',
        executionHostId: 'ssh:devbox'
      })
    ).toEqual({
      mode: 'pin',
      worktreeId: 'wt-1',
      executionHostId: 'ssh:devbox'
    })

    expect(
      normalizeAuxiliaryWindowChromeState({
        rightSidebarOpen: true,
        rightSidebarTab: 'plugin:acme.tools/panel',
        rightSidebarExplorerView: 'search',
        rightSidebarWidth: 120,
        activityBarPosition: 'side',
        windowMaximized: false
      })
    ).toEqual({
      rightSidebarOpen: true,
      rightSidebarTab: 'plugin:acme.tools/panel',
      rightSidebarExplorerView: 'search',
      rightSidebarWidth: 220,
      activityBarPosition: 'side',
      windowMaximized: false
    })
  })

  it('filters invalid and primary slot keys when normalizing auxiliaryWindows map', () => {
    const normalized = normalizeAuxiliaryWindowsMap({
      primary: { rightSidebarWidth: 300 },
      __proto__: { rightSidebarWidth: 300 },
      invalid: { rightSidebarWidth: 300 },
      'right-sidebar': {
        windowBounds: { x: 10, y: 20, width: 900, height: 700 },
        workspaceBinding: { mode: 'pin', worktreeId: '   ' }
      }
    })

    expect(normalized).toEqual({
      'right-sidebar': {
        windowBounds: { x: 10, y: 20, width: 900, height: 700 },
        workspaceBinding: { mode: 'follow' }
      }
    })
  })
})
