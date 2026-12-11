import { isValidGitCommitSha } from '../../shared/inline-chat/inline-chat-path-validation'
import type { InlineChatCommitAnchorWithCandidates } from './inline-chat-git-commit-candidates'
import type { Pass2CommitRenamesNode } from './inline-chat-git-rename-cache'
import type { Pass1BirthInfo, Pass1RenameStep } from './inline-chat-git-rename-parsing'

export type AncestryPair = { ancestorSha: string; descendantSha: string }

export type CutoffCommit = {
  commitSha: string
  firstParentSha: string | null
  renameInSourcePath?: string | null
}

export type RenamedAwayStep = {
  commitSha: string
  firstParentSha: string | null
  newPath: string
  isMerge: boolean
}

export type RevListCommitNode = {
  commitSha: string
  parentShas: string[]
}

/** Parse `git rev-list --parents` lines (`<sha> [<parent> ...]`) into DAG nodes. */
export function parseRevListParents(stdout: string): RevListCommitNode[] {
  const nodes: RevListCommitNode[] = []
  const seen = new Set<string>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const parts = rawLine.trim().split(/\s+/).filter(Boolean)
    const commitSha = parts[0]
    if (!commitSha || !isValidGitCommitSha(commitSha) || seen.has(commitSha)) {
      continue
    }
    const parentShas: string[] = []
    for (let index = 1; index < parts.length; index += 1) {
      if (isValidGitCommitSha(parts[index])) {
        parentShas.push(parts[index])
      }
    }
    seen.add(commitSha)
    nodes.push({ commitSha, parentShas })
  }
  return nodes
}

/** Sort a bounded commit window topologically newest-to-oldest (every child before its parents). */
export function sortCommitDagTopologicallyNewestFirst(
  nodes: readonly RevListCommitNode[]
): RevListCommitNode[] {
  if (nodes.length <= 1) {
    return [...nodes]
  }
  const nodeBySha = new Map<string, RevListCommitNode>()
  const childCount = new Map<string, number>()
  for (const node of nodes) {
    nodeBySha.set(node.commitSha, node)
    childCount.set(node.commitSha, 0)
  }
  for (const node of nodes) {
    for (const parentSha of node.parentShas) {
      const existing = childCount.get(parentSha)
      if (existing !== undefined) {
        childCount.set(parentSha, existing + 1)
      }
    }
  }
  const queue: RevListCommitNode[] = []
  for (const node of nodes) {
    if (childCount.get(node.commitSha) === 0) {
      queue.push(node)
    }
  }
  const sorted: RevListCommitNode[] = []
  const visited = new Set<string>()
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    const current = queue[cursor]
    if (visited.has(current.commitSha)) {
      continue
    }
    visited.add(current.commitSha)
    sorted.push(current)
    for (const parentSha of current.parentShas) {
      const remaining = childCount.get(parentSha)
      if (remaining === undefined) {
        continue
      }
      const next = remaining - 1
      childCount.set(parentSha, next)
      if (next === 0) {
        const parentNode = nodeBySha.get(parentSha)
        if (parentNode) {
          queue.push(parentNode)
        }
      }
    }
  }
  for (const node of nodes) {
    if (!visited.has(node.commitSha)) {
      sorted.push(node)
    }
  }
  return sorted
}

function addPathsToCommit(
  pathsByCommit: Map<string, Set<string>>,
  commitSha: string,
  paths: Iterable<string>
): void {
  let target = pathsByCommit.get(commitSha)
  if (!target) {
    target = new Set<string>()
    pathsByCommit.set(commitSha, target)
  }
  for (const path of paths) {
    target.add(path)
  }
}

function recordRenameStep(discoveredRenameSteps: Pass1RenameStep[], step: Pass1RenameStep): void {
  const exists = discoveredRenameSteps.some(
    (item) =>
      item.commitSha === step.commitSha &&
      item.oldPath === step.oldPath &&
      item.newPath === step.newPath
  )
  if (!exists) {
    discoveredRenameSteps.push(step)
  }
}

/**
 * Walk a topologically newest-to-oldest commit window, propagating tracked paths strictly from
 * child commits to their parents so parallel or out-of-order renames never chain falsely.
 */
export function walkCommitWindowRenames(params: {
  nodes: readonly Pass2CommitRenamesNode[]
  seedCommits: readonly string[]
  seedPaths: ReadonlySet<string>
  stopAtBirth: { commitSha: string; path: string } | null
  knownPaths: Set<string>
  discoveredRenameSteps: Pass1RenameStep[]
}): void {
  const pathsByCommit = new Map<string, Set<string>>()
  for (const seedSha of params.seedCommits) {
    addPathsToCommit(pathsByCommit, seedSha, params.seedPaths)
  }

  for (const node of params.nodes) {
    const activePaths = pathsByCommit.get(node.commitSha)
    if (!activePaths || activePaths.size === 0 || node.parentEdges.length === 0) {
      continue
    }
    const isMerge = node.parentEdges.length >= 2
    const basePaths = new Set<string>(activePaths)
    if (params.stopAtBirth !== null && node.commitSha === params.stopAtBirth.commitSha) {
      basePaths.delete(params.stopAtBirth.path)
    }
    if (basePaths.size === 0) {
      continue
    }
    for (const edge of node.parentEdges) {
      const replacedNewPaths = new Set<string>()
      const addedOldPaths = new Set<string>()
      for (const rename of edge.renames) {
        if (!basePaths.has(rename.newPath)) {
          continue
        }
        params.knownPaths.add(rename.oldPath)
        recordRenameStep(params.discoveredRenameSteps, {
          commitSha: node.commitSha,
          firstParentSha: edge.parentSha,
          isMerge,
          oldPath: rename.oldPath,
          newPath: rename.newPath
        })
        replacedNewPaths.add(rename.newPath)
        addedOldPaths.add(rename.oldPath)
      }
      const nextParentPaths = new Set<string>(basePaths)
      for (const replaced of replacedNewPaths) {
        nextParentPaths.delete(replaced)
      }
      for (const added of addedOldPaths) {
        nextParentPaths.add(added)
      }
      if (nextParentPaths.size > 0) {
        addPathsToCommit(pathsByCommit, edge.parentSha, nextParentPaths)
      }
    }
  }
}

/** Map each historical path to the newest commit that renamed this file away from it (preferring non-merge commits). */
export function buildRenamedAwayCommitMap(
  lookupPath: string,
  knownPaths: ReadonlySet<string>,
  renameSteps: readonly Pass1RenameStep[]
): Map<string, RenamedAwayStep> {
  const nonMergeMap = new Map<string, RenamedAwayStep>()
  const mergeFallbackMap = new Map<string, RenamedAwayStep>()
  for (const step of renameSteps) {
    if (step.commitSha === null || step.oldPath === lookupPath || !knownPaths.has(step.oldPath)) {
      continue
    }
    const targetMap = step.isMerge ? mergeFallbackMap : nonMergeMap
    if (!targetMap.has(step.oldPath)) {
      targetMap.set(step.oldPath, {
        commitSha: step.commitSha,
        firstParentSha: step.firstParentSha ?? null,
        newPath: step.newPath,
        isMerge: step.isMerge
      })
    }
  }
  return new Map<string, RenamedAwayStep>([...mergeFallbackMap, ...nonMergeMap])
}

/** Map each non-lookup historical path to the newest non-merge commit that renamed this file into it. */
export function buildRenamedIntoCommitMap(
  lookupPath: string,
  knownPaths: ReadonlySet<string>,
  renameSteps: readonly Pass1RenameStep[]
): Map<string, CutoffCommit> {
  const map = new Map<string, CutoffCommit>()
  for (const step of renameSteps) {
    if (
      step.commitSha === null ||
      step.isMerge ||
      step.newPath === lookupPath ||
      !knownPaths.has(step.newPath) ||
      map.has(step.newPath)
    ) {
      continue
    }
    map.set(step.newPath, {
      commitSha: step.commitSha,
      firstParentSha: step.firstParentSha ?? null,
      renameInSourcePath: step.oldPath
    })
  }
  return map
}

export function collectCandidateAncestryPairs(params: {
  matchingAnchors: readonly InlineChatCommitAnchorWithCandidates[]
  targetCommitSha: string
  knownPaths: ReadonlySet<string>
  pathAddCutoffs: ReadonlyMap<string, CutoffCommit>
  lineageBirth: CutoffCommit | null
  renamedAwayByPath: ReadonlyMap<string, RenamedAwayStep>
  renamedIntoByPath: ReadonlyMap<string, CutoffCommit>
}): AncestryPair[] {
  const {
    matchingAnchors,
    targetCommitSha,
    knownPaths,
    pathAddCutoffs,
    lineageBirth,
    renamedAwayByPath,
    renamedIntoByPath
  } = params
  const pairs: AncestryPair[] = []
  const pushCutoffPair = (targetCutoff: CutoffCommit | null, candidateSha: string): void => {
    if (
      targetCutoff !== null &&
      candidateSha !== targetCutoff.commitSha &&
      candidateSha !== targetCommitSha
    ) {
      pairs.push({ ancestorSha: targetCutoff.commitSha, descendantSha: candidateSha })
    }
  }
  for (const entry of matchingAnchors) {
    for (const candidate of entry.candidates) {
      pairs.push({ ancestorSha: candidate.commitSha, descendantSha: targetCommitSha })
      if (!knownPaths.has(candidate.filePath)) {
        continue
      }
      pushCutoffPair(pathAddCutoffs.get(candidate.filePath) ?? null, candidate.commitSha)
      pushCutoffPair(lineageBirth, candidate.commitSha)
      pushCutoffPair(renamedIntoByPath.get(candidate.filePath) ?? null, candidate.commitSha)
      const renamedAway = renamedAwayByPath.get(candidate.filePath)
      if (renamedAway !== undefined) {
        pairs.push({ ancestorSha: renamedAway.commitSha, descendantSha: candidate.commitSha })
      }
    }
  }
  return pairs
}

export function extractNonMergeBirth(
  pass1: { timedOut: boolean; renameLimitExceeded: boolean; birth: Pass1BirthInfo | null } | null
): CutoffCommit | null {
  if (
    pass1 === null ||
    pass1.timedOut ||
    pass1.renameLimitExceeded ||
    pass1.birth === null ||
    pass1.birth.isMerge ||
    pass1.birth.isRoot
  ) {
    return null
  }
  return { commitSha: pass1.birth.commitSha, firstParentSha: pass1.birth.parentShas[0] ?? null }
}
