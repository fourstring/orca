import { createContext, useContext } from 'react'

export const TabGroupEditorOnlyContext = createContext(false)

export function isAuxiliaryWorkbenchWindow(): boolean {
  return (
    typeof window !== 'undefined' && window.api?.windows?.bootstrap?.role === 'auxiliary-workbench'
  )
}

export function useIsEditorOnlyTabGroupHost(): boolean {
  return useContext(TabGroupEditorOnlyContext) || isAuxiliaryWorkbenchWindow()
}
