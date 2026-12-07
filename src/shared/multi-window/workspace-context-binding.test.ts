import { expect, it } from 'vitest'
import {
  reconcileAuxiliaryWorkspaceBinding,
  type AuxiliaryWorkspaceContextState
} from './workspace-context-binding'

it('keeps pinned workspace when primary switches and falls back to follow when pinned worktree disappears', () => {
  const initial: AuxiliaryWorkspaceContextState = {
    binding: { mode: 'follow' },
    effectiveWorktreeId: 'wt-pr',
    effectiveExecutionHostId: null
  }

  const pinned = reconcileAuxiliaryWorkspaceBinding(initial, { type: 'pin-current' })
  expect(pinned).toEqual({
    binding: { mode: 'pin', worktreeId: 'wt-pr', executionHostId: null },
    effectiveWorktreeId: 'wt-pr',
    effectiveExecutionHostId: null
  })

  const afterPrimarySwitch = reconcileAuxiliaryWorkspaceBinding(pinned, {
    type: 'primary-active-changed',
    activeWorktreeId: 'wt-other',
    executionHostId: null,
    creationSurfaceShown: false
  })
  expect(afterPrimarySwitch).toEqual({
    binding: { mode: 'pin', worktreeId: 'wt-pr', executionHostId: null },
    effectiveWorktreeId: 'wt-pr',
    effectiveExecutionHostId: null
  })

  const afterWorktreeDeleted = reconcileAuxiliaryWorkspaceBinding(afterPrimarySwitch, {
    type: 'catalog-reconciled',
    validWorktreeIds: new Set(['wt-other']),
    primaryActiveWorktreeId: 'wt-other',
    primaryExecutionHostId: null
  })
  expect(afterWorktreeDeleted).toEqual({
    binding: { mode: 'follow' },
    effectiveWorktreeId: 'wt-other',
    effectiveExecutionHostId: null
  })
})

it('falls back to follow when the pinned remote execution host is removed', () => {
  const pinnedRemote = reconcileAuxiliaryWorkspaceBinding(
    {
      binding: { mode: 'follow' },
      effectiveWorktreeId: 'wt-local',
      effectiveExecutionHostId: null
    },
    {
      type: 'pin-worktree',
      worktreeId: 'wt-remote',
      executionHostId: 'ssh:devbox'
    }
  )
  expect(pinnedRemote).toEqual({
    binding: { mode: 'pin', worktreeId: 'wt-remote', executionHostId: 'ssh:devbox' },
    effectiveWorktreeId: 'wt-remote',
    effectiveExecutionHostId: 'ssh:devbox'
  })

  const afterHostRemoved = reconcileAuxiliaryWorkspaceBinding(pinnedRemote, {
    type: 'catalog-reconciled',
    validWorktreeIds: new Set(['wt-remote', 'wt-local']),
    validExecutionHostIds: new Set(),
    primaryActiveWorktreeId: 'wt-local',
    primaryExecutionHostId: null
  })
  expect(afterHostRemoved).toEqual({
    binding: { mode: 'follow' },
    effectiveWorktreeId: 'wt-local',
    effectiveExecutionHostId: null
  })
})

it('holds the ready workspace steady in follow mode while creation surface is shown and adopts new worktree once ready', () => {
  const readyState: AuxiliaryWorkspaceContextState = {
    binding: { mode: 'follow' },
    effectiveWorktreeId: 'wt-ready',
    effectiveExecutionHostId: null
  }

  const duringCreation = reconcileAuxiliaryWorkspaceBinding(readyState, {
    type: 'primary-active-changed',
    activeWorktreeId: null,
    executionHostId: null,
    creationSurfaceShown: true
  })
  expect(duringCreation).toEqual({
    binding: { mode: 'follow' },
    effectiveWorktreeId: 'wt-ready',
    effectiveExecutionHostId: null
  })

  const afterCreation = reconcileAuxiliaryWorkspaceBinding(duringCreation, {
    type: 'primary-active-changed',
    activeWorktreeId: 'wt-created',
    executionHostId: 'ssh:devbox',
    creationSurfaceShown: false
  })
  expect(afterCreation).toEqual({
    binding: { mode: 'follow' },
    effectiveWorktreeId: 'wt-created',
    effectiveExecutionHostId: 'ssh:devbox'
  })
})
