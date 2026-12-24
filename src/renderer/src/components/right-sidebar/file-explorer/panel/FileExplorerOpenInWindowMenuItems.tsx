import React, { useMemo } from 'react'
import { Copy } from 'lucide-react'
import { LinkActionContextWindowTargets } from '@/components/link-actions/LinkActionWindowTargets'
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger
} from '@/components/ui/context-menu'
import { preventSecondaryMenuSelection } from '@/components/ui/prevent-secondary-menu-selection'
import type { FileSearchResultOwner } from '@/lib/files/search/file-search-result-owner'
import type { FileExplorerOperationOwner, TreeNode } from '../tree/file-explorer-types'
import {
  buildFileExplorerExplicitOpenSource,
  buildFileExplorerSearchResultExplicitOpenSource
} from './file-explorer-open-in-window'

/** Mounted inside open ContextMenuContent so window targets load only when the menu is open. */
export function FileExplorerOpenInWindowMenuItems({
  node,
  activeWorktreeId
}: {
  readonly node: TreeNode
  readonly activeWorktreeId: string | null
}): React.JSX.Element | null {
  const owner = node.operationOwner
  const ownerKind = owner?.kind
  const ownerConnectionId = owner?.kind === 'ssh' ? owner.connectionId : undefined
  const ownerEnvironmentId = owner?.kind === 'runtime' ? owner.environmentId : undefined
  const ownerExecutionHostId = owner?.kind === 'runtime' ? owner.executionHostId : undefined
  const ownerReadOnly = owner?.kind === 'runtime' ? owner.readOnly : undefined
  const source = useMemo(() => {
    if (node.isDirectory || !ownerKind) {
      return undefined
    }
    const stableOwner: FileExplorerOperationOwner =
      ownerKind === 'local'
        ? { kind: 'local' }
        : ownerKind === 'ssh'
          ? { kind: 'ssh', connectionId: ownerConnectionId! }
          : ownerKind === 'runtime'
            ? {
                kind: 'runtime',
                environmentId: ownerEnvironmentId!,
                executionHostId: ownerExecutionHostId!,
                ...(ownerReadOnly ? { readOnly: true } : {})
              }
            : { kind: 'unresolved' }
    return buildFileExplorerExplicitOpenSource({
      worktreeId: activeWorktreeId,
      filePath: node.path,
      relativePath: node.outsideProject ? node.path : node.relativePath,
      languageName: node.name,
      operationOwner: stableOwner,
      isSymlink: node.isSymlink
    })
  }, [
    activeWorktreeId,
    node.isDirectory,
    node.isSymlink,
    node.name,
    node.outsideProject,
    node.path,
    node.relativePath,
    ownerConnectionId,
    ownerEnvironmentId,
    ownerExecutionHostId,
    ownerKind,
    ownerReadOnly
  ])
  return <LinkActionContextWindowTargets source={source} />
}

export function FileExplorerSearchOpenInWindowMenuItems({
  filePath,
  relativePath,
  owner,
  line,
  column
}: {
  readonly filePath: string
  readonly relativePath: string
  readonly owner: FileSearchResultOwner | null | undefined
  readonly line?: number
  readonly column?: number
}): React.JSX.Element | null {
  const worktreeId = owner?.worktreeId
  const runtimeEnvironmentId = owner?.runtimeEnvironmentId ?? null
  const executionHostId = owner?.executionHostId
  const rootPath = owner?.rootPath
  const source = useMemo(() => {
    if (!worktreeId) {
      return undefined
    }
    const position =
      line !== undefined && Number.isInteger(line) && line >= 1
        ? {
            line,
            column: column !== undefined && Number.isInteger(column) && column >= 1 ? column : 1
          }
        : undefined
    return buildFileExplorerSearchResultExplicitOpenSource({
      filePath,
      relativePath,
      owner: { worktreeId, runtimeEnvironmentId, executionHostId, rootPath },
      position
    })
  }, [
    column,
    executionHostId,
    filePath,
    line,
    relativePath,
    rootPath,
    runtimeEnvironmentId,
    worktreeId
  ])
  return <LinkActionContextWindowTargets source={source} />
}

export function FileExplorerSearchResultRowMenu({
  children,
  copyValue,
  label,
  filePath,
  relativePath,
  owner,
  line,
  column
}: {
  readonly children: React.ReactElement
  readonly copyValue: string
  readonly label: string
  readonly filePath?: string
  readonly relativePath?: string
  readonly owner?: FileSearchResultOwner | null
  readonly line?: number
  readonly column?: number
}): React.JSX.Element {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent onPointerUpCapture={preventSecondaryMenuSelection}>
        {filePath && relativePath && owner ? (
          <FileExplorerSearchOpenInWindowMenuItems
            filePath={filePath}
            relativePath={relativePath}
            owner={owner}
            line={line}
            column={column}
          />
        ) : null}
        <ContextMenuItem onClick={() => window.api.ui.writeClipboardText(copyValue)}>
          <Copy className="size-3.5" />
          {label}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}
