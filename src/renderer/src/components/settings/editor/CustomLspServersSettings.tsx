import type React from 'react'
import { useId, useState } from 'react'
import { Plus, Trash2 } from 'lucide-react'
import {
  CustomLspServerConfigSchema,
  type CustomLspServerConfig
} from '../../../../../shared/lsp/server-descriptors/lsp-server-descriptor'
import { tokenizeCustomCommandTemplate } from '../../../../../shared/source-control/ai/generation/commit-message-prompt'
import { translate } from '@/i18n/i18n'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { Badge } from '../../ui/badge'
import { Button } from '../../ui/button'
import { Input } from '../../ui/input'
import { Label } from '../../ui/label'
import { Switch } from '../../ui/switch'
import { SearchableSetting } from '../section-layout/SearchableSetting'
import { SettingsGroup } from '../section-layout/SettingsGroup'
import { translateSearchKeyword } from '../search/settings-search-keywords'

export function getCustomLspServersSearchEntry(t: Translate = translate) {
  return {
    title: t('settings.customLspServers.title', 'Custom language servers'),
    description: t(
      'settings.customLspServers.description',
      'Configure custom stdio LSP servers such as gopls, zls, or lua-language-server.'
    ),
    keywords: [
      ...translateSearchKeyword('settings.customLspServers.keywordLsp', 'lsp'),
      ...translateSearchKeyword(
        'settings.customLspServers.keywordLanguageServer',
        'language server'
      ),
      ...translateSearchKeyword('settings.customLspServers.keywordGopls', 'gopls'),
      ...translateSearchKeyword('settings.customLspServers.keywordZls', 'zls'),
      ...translateSearchKeyword('settings.customLspServers.keywordLua', 'lua')
    ]
  }
}

function formatServerCommand(server: CustomLspServerConfig): string {
  const command = server.command ?? server.commandCandidates?.[0]?.command
  if (!command) {
    return ''
  }
  const args = server.args ?? server.commandCandidates?.[0]?.args ?? []
  return args.length > 0 ? `${command} ${args.join(' ')}` : command
}

function parseLanguageIds(raw: string): string[] {
  return raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
}

type CustomLspServersSettingsProps = {
  servers: readonly CustomLspServerConfig[] | undefined
  onChange: (next: CustomLspServerConfig[]) => void | Promise<unknown>
  id?: string
  title?: string
  description?: string
  forceVisible?: boolean
}

export function CustomLspServersSettings({
  servers,
  onChange,
  id,
  title,
  description,
  forceVisible = false
}: CustomLspServersSettingsProps): React.JSX.Element {
  const t = useTranslate()
  const baseId = useId()
  const entry = getCustomLspServersSearchEntry(t)
  const resolvedTitle = title ?? entry.title
  const resolvedDescription = description ?? entry.description
  const items = servers ?? []

  const [adding, setAdding] = useState(false)
  const [serverId, setServerId] = useState('')
  const [languages, setLanguages] = useState('')
  const [command, setCommand] = useState('')
  const [argsText, setArgsText] = useState('')
  const [error, setError] = useState('')

  const resetDraft = (): void => {
    setServerId('')
    setLanguages('')
    setCommand('')
    setArgsText('')
    setError('')
  }

  const openAddForm = (): void => {
    resetDraft()
    setAdding(true)
  }

  const cancelAdd = (): void => {
    resetDraft()
    setAdding(false)
  }

  const toggleServer = (targetId: string): void => {
    const next = items.map((server) =>
      server.id === targetId ? { ...server, enabled: server.enabled === false } : server
    )
    void onChange(next)
  }

  const removeServer = (targetId: string): void => {
    const next = items.filter((server) => server.id !== targetId)
    void onChange(next)
  }

  const handleAddSubmit = (event: React.FormEvent): void => {
    event.preventDefault()
    setError('')

    const trimmedId = serverId.trim()
    if (!trimmedId) {
      setError(t('settings.customLspServers.errorIdRequired', 'Enter a server ID.'))
      return
    }
    if (items.some((server) => server.id === trimmedId)) {
      setError(
        t('settings.customLspServers.errorDuplicateId', 'A server with this ID already exists.')
      )
      return
    }

    const languageIds = parseLanguageIds(languages)
    if (languageIds.length === 0) {
      setError(
        t('settings.customLspServers.errorLanguageRequired', 'Enter at least one language ID.')
      )
      return
    }

    const trimmedCommand = command.trim()
    if (!trimmedCommand) {
      setError(t('settings.customLspServers.errorCommandRequired', 'Enter a server command.'))
      return
    }

    const trimmedArgs = argsText.trim()
    let args: string[] | undefined
    if (trimmedArgs) {
      const tokenized = tokenizeCustomCommandTemplate(trimmedArgs, 'escape')
      if (!tokenized.ok) {
        setError(tokenized.error)
        return
      }
      if (tokenized.tokens.length > 0) {
        args = tokenized.tokens
      }
    }

    const candidate = CustomLspServerConfigSchema.safeParse({
      id: trimmedId,
      enabled: true,
      languageIds,
      command: trimmedCommand,
      ...(args ? { args } : {})
    })
    if (!candidate.success) {
      setError(
        candidate.error.issues[0]?.message ??
          t('settings.customLspServers.errorInvalid', 'Invalid language server configuration.')
      )
      return
    }

    void onChange([...items, candidate.data])
    resetDraft()
    setAdding(false)
  }

  return (
    <SearchableSetting
      id={id}
      title={resolvedTitle}
      description={resolvedDescription}
      keywords={entry.keywords}
      forceVisible={forceVisible}
    >
      <SettingsGroup
        title={resolvedTitle}
        description={resolvedDescription}
        action={
          !adding ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-custom-lsp-add=""
              onClick={openAddForm}
            >
              <Plus />
              {t('settings.customLspServers.addButton', 'Add server')}
            </Button>
          ) : null
        }
      >
        {items.length === 0 && !adding ? (
          <div data-settings-row="" className="py-3 text-xs text-muted-foreground">
            {t('settings.customLspServers.empty', 'No custom language servers configured.')}
          </div>
        ) : null}

        {items.map((server) => {
          const enabled = server.enabled !== false
          const commandLine = formatServerCommand(server)
          const label = server.displayName ?? server.id
          return (
            <div
              key={server.id}
              data-settings-row=""
              className="flex flex-wrap items-center justify-between gap-3 py-3"
            >
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="truncate text-sm font-medium text-foreground">{label}</span>
                  {server.displayName && server.displayName !== server.id ? (
                    <span className="font-mono text-xs text-muted-foreground">{server.id}</span>
                  ) : null}
                  {(server.languageIds ?? []).map((lang) => (
                    <Badge key={lang} variant="outline">
                      {lang}
                    </Badge>
                  ))}
                </div>
                {commandLine ? (
                  <p className="truncate font-mono text-xs text-muted-foreground">{commandLine}</p>
                ) : null}
              </div>

              <div className="flex shrink-0 items-center gap-2">
                <Switch
                  checked={enabled}
                  onCheckedChange={() => toggleServer(server.id)}
                  aria-label={t('settings.customLspServers.toggleAria', 'Toggle {{server}}', {
                    server: label
                  })}
                />
                <Button
                  type="button"
                  variant="ghost-muted-destructive"
                  size="icon-sm"
                  aria-label={t('settings.customLspServers.removeAria', 'Remove {{server}}', {
                    server: label
                  })}
                  onClick={() => removeServer(server.id)}
                >
                  <Trash2 />
                </Button>
              </div>
            </div>
          )
        })}

        {adding ? (
          <form data-settings-row="" className="space-y-3 py-4" onSubmit={handleAddSubmit}>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor={`${baseId}-id`}>
                  {t('settings.customLspServers.serverIdLabel', 'Server ID')}
                </Label>
                <Input
                  id={`${baseId}-id`}
                  data-custom-lsp-field="id"
                  value={serverId}
                  onChange={(event) => setServerId(event.target.value)}
                  placeholder={t('settings.customLspServers.serverIdPlaceholder', 'gopls')}
                  variant="code"
                  aria-invalid={Boolean(error && !serverId.trim())}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${baseId}-languages`}>
                  {t('settings.customLspServers.languagesLabel', 'Languages')}
                </Label>
                <Input
                  id={`${baseId}-languages`}
                  data-custom-lsp-field="languages"
                  value={languages}
                  onChange={(event) => setLanguages(event.target.value)}
                  placeholder={t('settings.customLspServers.languagesPlaceholder', 'go, gomod')}
                  variant="code"
                  aria-invalid={Boolean(error && parseLanguageIds(languages).length === 0)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${baseId}-command`}>
                  {t('settings.customLspServers.commandLabel', 'Command')}
                </Label>
                <Input
                  id={`${baseId}-command`}
                  data-custom-lsp-field="command"
                  value={command}
                  onChange={(event) => setCommand(event.target.value)}
                  placeholder={t('settings.customLspServers.commandPlaceholder', 'gopls')}
                  variant="code"
                  aria-invalid={Boolean(error && !command.trim())}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor={`${baseId}-args`}>
                  {t('settings.customLspServers.argsLabel', 'Arguments (optional)')}
                </Label>
                <Input
                  id={`${baseId}-args`}
                  data-custom-lsp-field="args"
                  value={argsText}
                  onChange={(event) => setArgsText(event.target.value)}
                  placeholder={t('settings.customLspServers.argsPlaceholder', 'serve')}
                  variant="code"
                />
              </div>
            </div>

            {error ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}

            <div className="flex items-center justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={cancelAdd}>
                {t('settings.customLspServers.cancelButton', 'Cancel')}
              </Button>
              <Button type="submit" size="sm" data-custom-lsp-submit="">
                {t('settings.customLspServers.submitButton', 'Add server')}
              </Button>
            </div>
          </form>
        ) : null}
      </SettingsGroup>
    </SearchableSetting>
  )
}
