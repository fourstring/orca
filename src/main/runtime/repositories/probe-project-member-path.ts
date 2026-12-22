import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  normalizeGitRemoteUrl,
  type GitRemoteIdentity
} from '../../../shared/git/remotes/git-remote-identity'
import { runTaskFolderGit } from '../workspaces/task-folder/task-folder-git'

export type ProbedProjectMemberPath = {
  path: string
  displayName: string
  kind: 'git' | 'folder'
  gitRemoteIdentity?: GitRemoteIdentity
}

function resolveMemberProbePath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    throw new Error('Member path is required')
  }
  if (trimmed.includes('\0')) {
    throw new Error('Path cannot contain null bytes')
  }
  if (trimmed === '~') {
    return os.homedir()
  }
  if (/^~[\\/]/.test(trimmed)) {
    return path.resolve(os.homedir(), trimmed.slice(2))
  }
  return path.resolve(trimmed)
}

export async function probeProjectMemberPath(rawPath: string): Promise<ProbedProjectMemberPath> {
  const targetPath = resolveMemberProbePath(rawPath)
  const targetStat = await fs.stat(targetPath)
  if (!targetStat.isDirectory()) {
    throw new Error(`${targetPath} is not a directory`)
  }
  let kind: 'git' | 'folder' = 'folder'
  let gitRemoteIdentity: GitRemoteIdentity | undefined
  try {
    const gitStat = await fs.lstat(path.join(targetPath, '.git'))
    if (gitStat.isSymbolicLink() || (!gitStat.isDirectory() && !gitStat.isFile())) {
      throw new Error('Not a real git marker')
    }
    kind = 'git'
    const remoteUrl = (
      await runTaskFolderGit(targetPath, ['config', '--get', 'remote.origin.url']).catch(() => '')
    ).trim()
    const canonicalKey = remoteUrl ? normalizeGitRemoteUrl(remoteUrl) : null
    if (canonicalKey) {
      gitRemoteIdentity = { canonicalKey, remoteName: 'origin', remoteUrl }
    }
  } catch {
    kind = 'folder'
  }
  return {
    path: targetPath,
    displayName: path.basename(targetPath) || targetPath,
    kind,
    ...(gitRemoteIdentity ? { gitRemoteIdentity } : {})
  }
}
