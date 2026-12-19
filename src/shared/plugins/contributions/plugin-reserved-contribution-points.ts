import { z } from 'zod'
import { pluginFieldDoc, PLUGIN_MANIFEST_V2_SINCE } from '../manifest/plugin-schema-field-docs'

/** `contributes` keys held for planned points, so each can ship later as an additive minor
 *  instead of a new manifest format. Each must stay empty until its format is defined.
 *  `skills` keeps the meaning agent-plugin formats such as Claude Code's give it; `agents` is left
 *  unclaimed because those formats use it for subagent files. */
export const PLUGIN_RESERVED_CONTRIBUTION_POINTS = {
  agentHarnesses: 'coding-agent harness definitions',
  skills: 'agent skills',
  taskSources: 'task sources',
  connections: 'account connections',
  sidebarCards: 'sidebar cards'
} as const

export type PluginReservedContributionPoint = keyof typeof PLUGIN_RESERVED_CONTRIBUTION_POINTS

/** The intended shape of each reserved point. */
export const PLUGIN_PLANNED_CONTRIBUTION_POINTS: Readonly<
  Record<PluginReservedContributionPoint, string>
> = {
  taskSources:
    'Issue and task providers such as Asana, Linear or Jira, declared as data that a worker fills with tasks.',
  connections:
    'Account providers with a host-run sign-in, so a plugin never handles credentials itself.',
  agentHarnesses:
    'New coding-agent harnesses described as data: how to launch them and read their status.',
  sidebarCards: 'Declarative left-sidebar cards with fixed layouts whose values a worker updates.',
  skills: 'Agent skills shipped as files that Orca installs for the agents it launches.'
}

function reservedList(purpose: string) {
  // Why a refine, not max(0): the issue then carries the reason; maxItems still reaches editors.
  return z
    .array(z.unknown())
    .refine((list) => list.length === 0, `is reserved for ${purpose} and must be empty for now`)
    .optional()
    .meta({
      ...pluginFieldDoc(
        `Reserved for ${purpose}; must be empty until their format is defined.`,
        PLUGIN_MANIFEST_V2_SINCE
      ),
      maxItems: 0
    })
}

export const pluginReservedContributesFields = {
  agentHarnesses: reservedList(PLUGIN_RESERVED_CONTRIBUTION_POINTS.agentHarnesses),
  skills: reservedList(PLUGIN_RESERVED_CONTRIBUTION_POINTS.skills),
  taskSources: reservedList(PLUGIN_RESERVED_CONTRIBUTION_POINTS.taskSources),
  connections: reservedList(PLUGIN_RESERVED_CONTRIBUTION_POINTS.connections),
  sidebarCards: reservedList(PLUGIN_RESERVED_CONTRIBUTION_POINTS.sidebarCards)
} satisfies Record<PluginReservedContributionPoint, z.ZodType>
