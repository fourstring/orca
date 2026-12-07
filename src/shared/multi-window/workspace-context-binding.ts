import type { AuxiliaryWorkspaceBinding } from './window-descriptor-types'

export type AuxiliaryWorkspaceContextState = {
  binding: AuxiliaryWorkspaceBinding
  effectiveWorktreeId: string | null
  effectiveExecutionHostId: string | null
}

export type AuxiliaryWorkspaceBindingEvent =
  | {
      type: 'primary-active-changed'
      activeWorktreeId: string | null
      executionHostId: string | null
      creationSurfaceShown: boolean
    }
  | { type: 'pin-current' }
  | { type: 'pin-worktree'; worktreeId: string; executionHostId: string | null }
  | {
      type: 'unpin-to-follow'
      primaryActiveWorktreeId: string | null
      primaryExecutionHostId: string | null
    }
  | {
      type: 'catalog-reconciled'
      validWorktreeIds: ReadonlySet<string>
      validExecutionHostIds?: ReadonlySet<string>
      primaryActiveWorktreeId: string | null
      primaryExecutionHostId: string | null
    }

export function createAuxiliaryWorkspaceContextState(
  binding: AuxiliaryWorkspaceBinding,
  primaryActiveWorktreeId: string | null,
  primaryExecutionHostId: string | null
): AuxiliaryWorkspaceContextState {
  if (binding.mode === 'pin') {
    return {
      binding,
      effectiveWorktreeId: binding.worktreeId,
      effectiveExecutionHostId: binding.executionHostId
    }
  }
  return {
    binding,
    effectiveWorktreeId: primaryActiveWorktreeId,
    effectiveExecutionHostId: primaryExecutionHostId
  }
}

function isTargetValid(
  worktreeId: string | null,
  executionHostId: string | null,
  validWorktreeIds: ReadonlySet<string>,
  validExecutionHostIds?: ReadonlySet<string>
): boolean {
  if (worktreeId === null) {
    return true
  }
  if (!validWorktreeIds.has(worktreeId)) {
    return false
  }
  if (
    executionHostId !== null &&
    validExecutionHostIds !== undefined &&
    !validExecutionHostIds.has(executionHostId)
  ) {
    return false
  }
  return true
}

export function reconcileAuxiliaryWorkspaceBinding(
  state: AuxiliaryWorkspaceContextState,
  event: AuxiliaryWorkspaceBindingEvent
): AuxiliaryWorkspaceContextState {
  switch (event.type) {
    case 'primary-active-changed': {
      if (state.binding.mode === 'pin') {
        return state
      }
      // Hold the last ready workspace steady while the primary window shows the creation surface.
      if (event.creationSurfaceShown && state.effectiveWorktreeId !== null) {
        return state
      }
      if (
        state.effectiveWorktreeId === event.activeWorktreeId &&
        state.effectiveExecutionHostId === event.executionHostId
      ) {
        return state
      }
      return {
        binding: state.binding,
        effectiveWorktreeId: event.activeWorktreeId,
        effectiveExecutionHostId: event.executionHostId
      }
    }

    case 'pin-current': {
      if (state.effectiveWorktreeId === null) {
        return state
      }
      if (
        state.binding.mode === 'pin' &&
        state.binding.worktreeId === state.effectiveWorktreeId &&
        state.binding.executionHostId === state.effectiveExecutionHostId
      ) {
        return state
      }
      return {
        binding: {
          mode: 'pin',
          worktreeId: state.effectiveWorktreeId,
          executionHostId: state.effectiveExecutionHostId
        },
        effectiveWorktreeId: state.effectiveWorktreeId,
        effectiveExecutionHostId: state.effectiveExecutionHostId
      }
    }

    case 'pin-worktree': {
      if (
        state.binding.mode === 'pin' &&
        state.binding.worktreeId === event.worktreeId &&
        state.binding.executionHostId === event.executionHostId &&
        state.effectiveWorktreeId === event.worktreeId &&
        state.effectiveExecutionHostId === event.executionHostId
      ) {
        return state
      }
      return {
        binding: {
          mode: 'pin',
          worktreeId: event.worktreeId,
          executionHostId: event.executionHostId
        },
        effectiveWorktreeId: event.worktreeId,
        effectiveExecutionHostId: event.executionHostId
      }
    }

    case 'unpin-to-follow': {
      if (
        state.binding.mode === 'follow' &&
        state.effectiveWorktreeId === event.primaryActiveWorktreeId &&
        state.effectiveExecutionHostId === event.primaryExecutionHostId
      ) {
        return state
      }
      return {
        binding: { mode: 'follow' },
        effectiveWorktreeId: event.primaryActiveWorktreeId,
        effectiveExecutionHostId: event.primaryExecutionHostId
      }
    }

    case 'catalog-reconciled': {
      if (state.binding.mode === 'pin') {
        if (
          isTargetValid(
            state.binding.worktreeId,
            state.binding.executionHostId,
            event.validWorktreeIds,
            event.validExecutionHostIds
          )
        ) {
          return state
        }
        return {
          binding: { mode: 'follow' },
          effectiveWorktreeId: event.primaryActiveWorktreeId,
          effectiveExecutionHostId: event.primaryExecutionHostId
        }
      }

      if (
        !isTargetValid(
          state.effectiveWorktreeId,
          state.effectiveExecutionHostId,
          event.validWorktreeIds,
          event.validExecutionHostIds
        )
      ) {
        return {
          binding: state.binding,
          effectiveWorktreeId: event.primaryActiveWorktreeId,
          effectiveExecutionHostId: event.primaryExecutionHostId
        }
      }
      return state
    }
  }
}
