import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { isWindowsStylePath } from '../descriptor-registry/lsp-project-root-resolver'

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

/**
 * Walks an existing directory subtree (without following symlinks or directory junctions)
 * and rejects if any nested `.git` directory or `.git` worktree gitfile exists inside it.
 */
export async function findNestedGitMetadataConflict(
  directoryFsPath: string,
  logicalDisplayPath: string
): Promise<string | null> {
  const pathApi = isWindowsStylePath(directoryFsPath) ? path.win32 : path.posix
  const queue: string[] = [directoryFsPath]

  while (queue.length > 0) {
    const currentDir = queue.pop()!
    const outcome = await readdir(currentDir, { withFileTypes: true, encoding: 'utf8' }).then(
      (entries) => ({ ok: true as const, entries }),
      (error: unknown) => ({ ok: false as const, error })
    )
    if (!outcome.ok) {
      if (isErrnoCode(outcome.error, 'ENOENT') || isErrnoCode(outcome.error, 'ENOTDIR')) {
        continue
      }
      return `Unable to inspect directory subtree before workspace edit: ${logicalDisplayPath}`
    }

    for (const entry of outcome.entries) {
      if (entry.name.toLowerCase() === '.git') {
        return `Refusing workspace edit affecting nested .git metadata inside ${logicalDisplayPath}`
      }
      if (!entry.isSymbolicLink() && entry.isDirectory()) {
        queue.push(pathApi.join(currentDir, entry.name))
      }
    }
  }

  return null
}
