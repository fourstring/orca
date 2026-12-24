export type GroupSide = 'left' | 'right' | 'up' | 'down'

/** An optional last group expands the split target to a branch. */
export type NewGroupSplit = {
  besideGroupId: string
  besideLastGroupId?: string
  direction: GroupSide
}

export type TabMoveStep = { tabId: string; index: number; afterTabId?: string | null }

/** Both group identities refer to the layout before any move or fold. */
export type EditorTabFold = {
  tabId: string
  fromGroupId: string
  survivorTabId: string
  survivorGroupId: string
}

/** Apply the optional editor folds and ordered moves in one write and one frame. */
export type MoveTabsCommand = {
  type: 'moveTabs'
  toGroupId: string
  moves: TabMoveStep[]
  editorFolds?: EditorTabFold[]
  split?: { besideGroupId: string; direction: 'right' }
}
