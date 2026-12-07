import { describe, expect, it } from 'vitest'
import {
  PERSISTED_UI_FIELD_SCOPE,
  partitionAuxiliaryPersistedUIDiff
} from './persisted-ui-field-scope'

describe('persisted-ui-field-scope', () => {
  it('routes window-local chrome, worktree-keyed prefs, global shared prefs, and drops primary-left-sidebar-only and activity marks', () => {
    const result = partitionAuxiliaryPersistedUIDiff({
      sidebarWidth: 320,
      rightSidebarWidth: 420,
      activityBarOrder: ['explorer', 'git'],
      showDotfilesByWorktree: { wt1: false },
      acknowledgedAgentsByPaneKey: { 'wt1:pane-1': 123456 }
    })

    expect(result.uiSetPatch).toEqual({
      activityBarOrder: ['explorer', 'git']
    })
    expect(result.worktreeKeyedFieldsChanged).toEqual(['showDotfilesByWorktree'])
    expect(result.auxiliaryLocalPatch).toEqual({
      rightSidebarWidth: 420
    })
    expect('sidebarWidth' in result.uiSetPatch).toBe(false)
    expect('sidebarWidth' in result.auxiliaryLocalPatch).toBe(false)
    expect(result.worktreeKeyedFieldsChanged).not.toContain('sidebarWidth')
    expect('acknowledgedAgentsByPaneKey' in result.uiSetPatch).toBe(false)
  })

  it('classifies all 32 PersistedUIWriteBaseline fields with exact 5/15/12 counts', () => {
    const entries = Object.entries(PERSISTED_UI_FIELD_SCOPE)
    expect(entries).toHaveLength(32)
    expect(entries.filter(([, scope]) => scope === 'window-local-chrome')).toHaveLength(5)
    expect(entries.filter(([, scope]) => scope === 'primary-left-sidebar-only')).toHaveLength(15)
    expect(entries.filter(([, scope]) => scope === 'global-shared')).toHaveLength(12)
  })
})
