/** Below this much room under the field, the picker opens above it instead. */
const AGENT_LAUNCH_PICKER_MIN_HEIGHT = 240
/** A leading choice row, which sits over the tabs and takes its room from the model list. */
const AGENT_LAUNCH_PICKER_LEADING_ROW_HEIGHT = 40

export type AgentLaunchPickerPlacement = {
  side: 'top' | 'bottom'
  maxHeight: number
  boundary?: HTMLElement
}

/** Picks the side from the field's position alone, so async pane content cannot flip it between opens. */
export function agentLaunchPickerPlacement(
  trigger: Pick<DOMRect, 'top' | 'bottom'>,
  viewportHeight: number,
  gap: number,
  leadingRows = 0
): AgentLaunchPickerPlacement {
  const below = Math.floor(viewportHeight - trigger.bottom - gap)
  const above = Math.floor(trigger.top - gap)
  const minHeight =
    AGENT_LAUNCH_PICKER_MIN_HEIGHT + leadingRows * AGENT_LAUNCH_PICKER_LEADING_ROW_HEIGHT
  return below >= minHeight || below >= above
    ? { side: 'bottom', maxHeight: Math.max(below, 0) }
    : { side: 'top', maxHeight: Math.max(above, 0) }
}

export function readAgentLaunchPickerPlacement(
  trigger: HTMLElement,
  gap: number,
  inline?: boolean,
  leadingRows = 0
): AgentLaunchPickerPlacement {
  const view = trigger.ownerDocument.defaultView ?? window
  const boundary = inline ? trigger.closest<HTMLElement>('[data-slot="dialog-content"]') : null
  const rect = trigger.getBoundingClientRect()
  if (boundary) {
    const bounds = boundary.getBoundingClientRect()
    // Floating windows inside an enclosing dialog can sit near its top or bottom edge.
    if (bounds.height > 0 && trigger.closest('[data-slot="inline-chat-floating-window"]')) {
      const placed = agentLaunchPickerPlacement(
        { top: rect.top - bounds.top, bottom: rect.bottom - bounds.top },
        bounds.height,
        gap,
        leadingRows
      )
      return { ...placed, boundary }
    }
    // The inline switcher sits just above the form footer.
    return { side: 'top', maxHeight: view.innerHeight, boundary }
  }
  return agentLaunchPickerPlacement(rect, view.innerHeight, gap, leadingRows)
}
