import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'
import { fileList } from './plugin-contribution-file-list'
import type { PluginContribution } from './plugin-contributions'

export function withMode(
  kindLabel: string,
  mode: 'light' | 'dark' | 'unknown' | undefined,
  t: Translate = translate
): string {
  if (mode === 'dark') {
    return `${kindLabel} · ${t('auto.components.settings.pluginContributions.dark', 'Dark')}`
  }
  if (mode === 'light') {
    return `${kindLabel} · ${t('auto.components.settings.pluginContributions.light', 'Light')}`
  }
  return kindLabel
}

/** Each item's text, or its id when it shows only an icon. */
export function statusBarItemTitles(
  items: readonly { id: string; text?: string }[] | undefined
): string[] {
  return (items ?? []).map((item) => item.text || item.id)
}

export function statusBarContributionRows(
  titles: readonly string[],
  t: Translate = translate
): PluginContribution[] {
  const detail = t('auto.components.settings.pluginContributions.statusBar', 'Status bar')
  return titles.map((title, index) => ({
    key: `statusBarItems:${index}`,
    kind: 'statusBarItems',
    title,
    detail,
    tone: 'default'
  }))
}

export function fontContributionRows(
  families: readonly string[],
  t: Translate = translate
): PluginContribution[] {
  const detail = t(
    'auto.components.settings.pluginContributions.font',
    'Font for the terminal, editor or interface'
  )
  return families.map((title, index) => ({
    key: `fonts:${index}`,
    kind: 'fonts',
    title,
    detail,
    tone: 'default'
  }))
}

/** Each server with its URL or the command line that starts it, so a review shows what runs. */
export function mcpServerContributionRows(
  servers: readonly { name: string; detail: string }[],
  t: Translate = translate
): PluginContribution[] {
  const label = t('auto.components.settings.PluginDetailSections.mcpServer', 'MCP server')
  return servers.map((server, index) => ({
    key: `mcpServers:${index}`,
    kind: 'mcpServers',
    title: server.name,
    detail: server.detail ? `${label} · ${server.detail}` : label,
    tone: 'default'
  }))
}

export function lspServerContributionRows(
  servers: readonly { name: string; detail: string }[],
  t: Translate = translate
): PluginContribution[] {
  const label = t('auto.components.settings.PluginDetailSections.lspServer', 'Language server')
  return servers.map((server, index) => ({
    key: `lspServers:${index}`,
    kind: 'lspServers',
    title: server.name,
    detail: server.detail ? `${label} · ${server.detail}` : label,
    tone: 'default'
  }))
}

export function vmRecipeContributionRows(
  titles: readonly string[],
  t: Translate = translate
): PluginContribution[] {
  const detail = t('auto.components.settings.PluginDetailSections.recipe', 'Machine recipe')
  return titles.map((title, index) => ({
    key: `vmRecipes:${index}`,
    kind: 'vmRecipes',
    title,
    detail,
    tone: 'default'
  }))
}

export function syntaxContributionRows(
  syntaxes: readonly {
    id: string
    label: string
    extensions: readonly string[]
    filenames: readonly string[]
    failed?: boolean
  }[],
  t: Translate = translate
): PluginContribution[] {
  const label = t('auto.components.settings.PluginDetailSections.typeSyntax', 'Syntax highlighting')
  return syntaxes.map((syntax) => {
    const files = fileList(syntax.extensions, syntax.filenames)
    return {
      key: `syntaxes:${syntax.id}`,
      kind: 'syntaxes',
      title: syntax.label,
      detail: syntax.failed
        ? t(
            'auto.components.settings.PluginSettingsRow.syntaxFailed',
            'Highlighting stopped: this grammar failed.'
          )
        : files
          ? `${label} · ${files}`
          : label,
      tone: syntax.failed ? 'destructive' : 'default'
    }
  })
}

export function panelContributionRows(
  panels: readonly string[],
  t: Translate = translate
): PluginContribution[] {
  const detail = t('auto.components.settings.PluginDetailSections.panel', 'Sidebar panel')
  return panels.map((title, index) => ({
    key: `panels:${index}`,
    kind: 'panels',
    title,
    detail,
    tone: 'default'
  }))
}

export function newFileContributionRows(
  newFiles: readonly { title: string; extension: string }[],
  t: Translate = translate
): PluginContribution[] {
  // Why no name: the row title is the menu item itself, so title and detail read as one line.
  const label = t('auto.components.settings.pluginContributions.newFileMenu', 'Adds to the + menu')
  return newFiles.map((newFile, index) => ({
    key: `newFiles:${index}`,
    kind: 'newFiles',
    title: newFile.title,
    detail: newFile.extension ? `${label} · ${newFile.extension}` : label,
    tone: 'default'
  }))
}
