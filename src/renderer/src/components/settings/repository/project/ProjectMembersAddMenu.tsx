import { useRef } from 'react'
import {
  ChevronDown,
  Cloud,
  Folder,
  FolderPlus,
  GitBranch,
  Link2,
  Plus,
  RefreshCw
} from 'lucide-react'
import type { Repo } from '../../../../../../shared/repository/repo-types'
import { isFolderRepo } from '../../../../../../shared/repository/repo-kind'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '../../../ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger
} from '../../../ui/dropdown-menu'

type ProjectMembersAddMenuProps = {
  repo: Repo
  canBrowseHost: boolean
  isRemoteBrowse: boolean
  availableRepos: readonly Repo[]
  saving: boolean
  onBrowseFromDisk: () => void
  onRefreshFolderRepositories: () => void
  onLinkExistingRepo: (candidate: Repo) => void
}

export function ProjectMembersAddMenu({
  repo,
  canBrowseHost,
  isRemoteBrowse,
  availableRepos,
  saving,
  onBrowseFromDisk,
  onRefreshFolderRepositories,
  onLinkExistingRepo
}: ProjectMembersAddMenuProps): React.JSX.Element {
  const t = useTranslate()
  const openingRemotePickerRef = useRef(false)

  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="sm" variant="secondary" disabled={saving}>
          <Plus className="size-3.5" />
          {t('settings.project.members.addMenu', 'Add')}
          <ChevronDown className="size-3 opacity-70" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-64"
        onCloseAutoFocus={(event) => {
          if (openingRemotePickerRef.current) {
            openingRemotePickerRef.current = false
            event.preventDefault()
          }
        }}
      >
        {canBrowseHost ? (
          <DropdownMenuItem
            onSelect={() => {
              if (isRemoteBrowse) {
                openingRemotePickerRef.current = true
              }
              onBrowseFromDisk()
            }}
          >
            <FolderPlus className="size-4" />
            {t('settings.project.members.addPlainFolder', 'Add repository or folder from disk…')}
          </DropdownMenuItem>
        ) : null}
        {canBrowseHost && isFolderRepo(repo) ? (
          <DropdownMenuItem onSelect={onRefreshFolderRepositories}>
            <RefreshCw className="size-4" />
            {t('settings.project.members.refreshFolderRepos', 'Scan folder for repositories…')}
          </DropdownMenuItem>
        ) : null}
        <DropdownMenuItem disabled>
          <Cloud className="size-4" />
          <div className="flex flex-col">
            <span>
              {t('settings.project.members.connectGitHubRepo', 'Connect GitHub repository…')}
            </span>
            <span className="text-2xs text-muted-foreground">
              {t(
                'settings.project.members.connectGitHubRepoSoon',
                'GitHub App · Coming with Cloud'
              )}
            </span>
          </div>
        </DropdownMenuItem>
        {availableRepos.length > 0 ? (
          <>
            {canBrowseHost ? <DropdownMenuSeparator /> : null}
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>
                <Link2 className="size-4" />
                {t('settings.project.members.linkExistingSubmenu', 'Link existing repository')}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent className="w-60">
                <div className="scrollbar-sleek max-h-64 overflow-y-auto">
                  {availableRepos.map((candidate) => (
                    <DropdownMenuItem
                      key={candidate.id}
                      onSelect={() => onLinkExistingRepo(candidate)}
                    >
                      {isFolderRepo(candidate) ? (
                        <Folder className="size-3.5 text-muted-foreground" />
                      ) : (
                        <GitBranch className="size-3.5 text-muted-foreground" />
                      )}
                      <span className="truncate">{candidate.displayName}</span>
                    </DropdownMenuItem>
                  ))}
                </div>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
