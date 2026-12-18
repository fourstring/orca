import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ElectronApplication, Page } from '@stablyai/playwright-test'
import {
  readAcpStubLedger,
  type AcpStubPromptLedgerEntry
} from '../fixtures/structured-acp-stub/acp-stub-contract'
import { GOLDEN_GIT_AUTHOR_EMAIL, GOLDEN_GIT_AUTHOR_NAME } from './golden-source-control'

export const INLINE_CHAT_VIEWPORT = { width: 1440, height: 900 } as const
export const ANCHOR_TARGET_PATH = 'src/anchor-target.ts'
export const DIFF_CASE_PATH = 'src/diff-case.ts'
export const STAGED_CASE_PATH = 'src/staged-case.ts'
export const LARGE_DIFF_PATH = 'src/large-diff.ts'
export const RICH_MARKDOWN_PATH = 'docs/rich-guide.md'
export const VIRTUALIZED_MARKDOWN_PATH = 'docs/virtualized-long.md'
export const COMMIT_SEED_SUBJECT = 'feat(inline-chat): seed committed diff baseline'
export const ANCHOR_LINE_A = 'export const inlineChatAnchorAlpha = "ANCHOR_ALPHA_LINE"'
export const ANCHOR_LINE_B = 'export const inlineChatAnchorBeta = "ANCHOR_BETA_LINE"'
export const ANCHOR_LINE_C = 'export const inlineChatAnchorGamma = "ANCHOR_GAMMA_LINE"'
export const MD_PROSE_TARGET = 'Deterministic markdown inline chat target sentence.'
export const MD_CALLOUT_TARGET = 'Callout anchor sentence for round-trip fidelity.'
export const MD_VIRTUAL_TOP_TARGET = 'Virtualized top anchor target sentence for remount check.'

export type InlineChatStubPaths = {
  readonly rootDir: string
  readonly logFile: string
  readonly stateFile: string
  readonly blockReadyFile: string
  readonly opencodeDbPath: string
}

export type InlineChatFixtureRepo = {
  readonly rootDir: string
  readonly repoPath: string
  readonly worktreeAPath: string
  readonly worktreeABranch: string
  readonly worktreeBPath: string
  readonly worktreeBBranch: string
  readonly initialCommitSha: string
  readonly seededCommitSha: string
  readonly cleanup: () => void
}

export type GeometryRect = {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
  readonly width: number
  readonly height: number
}

function runGit(cwd: string, args: readonly string[]): string {
  return execFileSync(
    'git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgsign=false', ...args],
    { cwd, stdio: 'pipe', encoding: 'utf8' }
  ).trim()
}

function writeTextFile(root: string, relPath: string, content: string): void {
  const absPath = path.join(root, relPath)
  mkdirSync(path.dirname(absPath), { recursive: true })
  writeFileSync(absPath, content, 'utf8')
}

function buildDiffCaseBaseSource(): string {
  const lines = [
    '// Diff case base file for 4-state & hideUnchangedRegions coverage.',
    'export const diffCaseVersion = 1',
    'export const diffOriginalTopLine = "ORIGINAL_TOP_ANCHOR_TEXT"',
    'export const diffOriginalSecondLine = "ORIGINAL_SECOND_ANCHOR_TEXT"',
    'export const diffAnchorMarker = "DIFF_UNCHANGED_NEAR_TOP"'
  ]
  for (let i = 6; i <= 78; i += 1) {
    lines.push(`export const unchangedLine${i} = ${i}`)
  }
  lines.push('export const diffHiddenMiddleTarget = "HIDDEN_MIDDLE_ANCHOR_TARGET"')
  for (let i = 80; i <= 115; i += 1) {
    lines.push(`export const unchangedTailLine${i} = ${i}`)
  }
  lines.push('export const diffBottomOriginal = "ORIGINAL_BOTTOM_LINE"')
  return `${lines.join('\n')}\n`
}

function buildVirtualizedMarkdownSource(): string {
  const head = [
    '---\ntitle: Virtualized Long Markdown\n---\n',
    `# Virtualized Document Start\n\n${MD_VIRTUAL_TOP_TARGET}\n`,
    '> [!NOTE]\n> Virtualized callout banner above long body.\n',
    '$$\na^2 + b^2 = c^2\n$$\n'
  ]
  const filler =
    'Deterministic virtualized markdown filler paragraph exceeding the 600KB threshold cleanly to trigger block windowing and remounting.'
  const sections: string[] = []
  for (let i = 1; i <= 3800; i += 1) {
    sections.push(`## Section ${i}\n\nParagraph ${i}: ${filler} Marker token VSEC_${i}.\n`)
  }
  return `${head.join('\n')}\n${sections.join('\n')}\n# Virtualized Document End\n\nVIRTUALIZED_BOTTOM_SENTINEL_LINE\n`
}

export function createInlineChatStubPaths(): InlineChatStubPaths {
  const rootDir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orca-ic-stub-')))
  return {
    rootDir,
    logFile: path.join(rootDir, 'acp-stub-ledger.jsonl'),
    stateFile: path.join(rootDir, 'acp-stub-state.json'),
    blockReadyFile: path.join(rootDir, 'acp-stub-block-ready.json'),
    opencodeDbPath: path.join(rootDir, 'opencode2-stub.db')
  }
}

export function createInlineChatFixtureRepo(): InlineChatFixtureRepo {
  const rootDir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'orca-ic-repo-')))
  const repoPath = path.join(rootDir, 'main-repo')
  const worktreeAPath = path.join(rootDir, 'wt-a')
  const worktreeBPath = path.join(rootDir, 'wt-b')
  const suffix = randomUUID().slice(0, 8)
  const worktreeABranch = `ic-wt-a-${suffix}`
  const worktreeBBranch = `ic-wt-b-${suffix}`

  mkdirSync(repoPath, { recursive: true })
  runGit(repoPath, ['init', '-b', 'main'])
  runGit(repoPath, ['config', 'user.name', GOLDEN_GIT_AUTHOR_NAME])
  runGit(repoPath, ['config', 'user.email', GOLDEN_GIT_AUTHOR_EMAIL])

  const anchorSource = [
    '// Deterministic inline-chat anchor fixture file.',
    'export const headerVersion = 1',
    'export const headerReady = true',
    'export const spacerBeforeAnchor = 4',
    '',
    ANCHOR_LINE_A,
    ANCHOR_LINE_B,
    ANCHOR_LINE_C,
    '',
    'export function computeInlineChatTotal(values: readonly number[]): number {',
    '  return values.reduce((acc, value) => acc + value, 0)',
    '}\n'
  ].join('\n')
  const richMarkdown = [
    '---\ntitle: Inline Chat Guide\nauthor: Orca E2E\n---\n',
    `# Inline Chat Markdown Guide\n\n${MD_PROSE_TARGET}\n`,
    `> [!NOTE]\n> ${MD_CALLOUT_TARGET}\n`,
    '$$\nE = mc^2\n$$\n',
    '```mermaid\ngraph TD\n  A[Start] --> B[End]\n```\n',
    'Trailing section for clean footer balance.\n'
  ].join('\n')

  writeTextFile(repoPath, 'README.md', '# Inline Chat Fixture\n\nPrimary readme.\n')
  writeTextFile(repoPath, '.gitattributes', 'src/no-diff-attr.ts -diff\n')
  writeTextFile(repoPath, 'src/no-diff-attr.ts', 'export const noDiffFlag = true\n')
  writeTextFile(repoPath, ANCHOR_TARGET_PATH, anchorSource)
  writeTextFile(repoPath, DIFF_CASE_PATH, buildDiffCaseBaseSource())
  writeTextFile(
    repoPath,
    STAGED_CASE_PATH,
    'export const stagedLineOne = "BASE_ONE"\nexport const stagedLineTwo = "BASE_TWO"\n'
  )
  writeTextFile(repoPath, RICH_MARKDOWN_PATH, richMarkdown)
  writeTextFile(repoPath, VIRTUALIZED_MARKDOWN_PATH, buildVirtualizedMarkdownSource())
  writeTextFile(repoPath, LARGE_DIFF_PATH, `${'const k = 1\n'.repeat(122_000)}`)

  runGit(repoPath, ['add', '-A'])
  runGit(repoPath, ['commit', '-m', 'chore(inline-chat): initial fixture'])
  const initialCommitSha = runGit(repoPath, ['rev-parse', 'HEAD'])

  const committedDiff = buildDiffCaseBaseSource()
    .replace('ORIGINAL_TOP_ANCHOR_TEXT', 'COMMITTED_TOP_MODIFIED_TEXT')
    .replace('ORIGINAL_BOTTOM_LINE', 'COMMITTED_BOTTOM_MODIFIED_LINE')
  writeTextFile(repoPath, DIFF_CASE_PATH, committedDiff)
  runGit(repoPath, ['add', DIFF_CASE_PATH])
  runGit(repoPath, ['commit', '-m', COMMIT_SEED_SUBJECT])
  const seededCommitSha = runGit(repoPath, ['rev-parse', 'HEAD'])

  runGit(repoPath, ['worktree', 'add', worktreeAPath, '-b', worktreeABranch])
  runGit(repoPath, ['worktree', 'add', worktreeBPath, '-b', worktreeBBranch])
  for (const wt of [worktreeAPath, worktreeBPath]) {
    runGit(wt, ['config', 'extensions.worktreeConfig', 'true'])
    runGit(wt, ['config', '--worktree', 'user.name', GOLDEN_GIT_AUTHOR_NAME])
    runGit(wt, ['config', '--worktree', 'user.email', GOLDEN_GIT_AUTHOR_EMAIL])
  }

  return {
    rootDir,
    repoPath: realpathSync.native(repoPath),
    worktreeAPath: realpathSync.native(worktreeAPath),
    worktreeABranch,
    worktreeBPath: realpathSync.native(worktreeBPath),
    worktreeBBranch,
    initialCommitSha,
    seededCommitSha,
    cleanup: () => rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
  }
}

export function commitLinesAboveAnchor(
  worktreePath: string,
  relPath: string,
  insertedLines: readonly string[],
  message: string
): string {
  const existing = runGit(worktreePath, ['show', `HEAD:${relPath}`])
  writeTextFile(worktreePath, relPath, `${insertedLines.join('\n')}\n${existing}\n`)
  runGit(worktreePath, ['add', relPath])
  runGit(worktreePath, ['commit', '-m', message])
  return runGit(worktreePath, ['rev-parse', 'HEAD'])
}

export function modifyAnchoredLineAndCommit(
  worktreePath: string,
  relPath: string,
  targetText: string,
  replacementText: string,
  message: string
): string {
  const existing = runGit(worktreePath, ['show', `HEAD:${relPath}`])
  if (!existing.includes(targetText)) {
    throw new Error(`Expected ${relPath} to contain ${targetText}`)
  }
  writeTextFile(worktreePath, relPath, `${existing.replace(targetText, replacementText)}\n`)
  runGit(worktreePath, ['add', relPath])
  runGit(worktreePath, ['commit', '-m', message])
  return runGit(worktreePath, ['rev-parse', 'HEAD'])
}

export function seedFourStateDiffs(worktreePath: string): void {
  const diffBase = runGit(worktreePath, ['show', `HEAD:${DIFF_CASE_PATH}`])
  writeTextFile(
    worktreePath,
    DIFF_CASE_PATH,
    `${diffBase
      .replace('COMMITTED_TOP_MODIFIED_TEXT', 'UNSTAGED_TOP_MODIFIED_TEXT')
      .replace('COMMITTED_BOTTOM_MODIFIED_LINE', 'UNSTAGED_BOTTOM_MODIFIED_LINE')}\n`
  )
  writeTextFile(
    worktreePath,
    STAGED_CASE_PATH,
    'export const stagedLineOne = "STAGED_MODIFIED_ONE"\nexport const stagedLineTwo = "BASE_TWO"\n'
  )
  runGit(worktreePath, ['add', STAGED_CASE_PATH])
  writeTextFile(
    worktreePath,
    LARGE_DIFF_PATH,
    `const largeDiffTopChange = 2\n${'const k = 1\n'.repeat(122_000)}`
  )
}

export async function readMainSessionSubscriberCount(
  app: ElectronApplication,
  sessionId: string
): Promise<number> {
  return app.evaluate((_, id) => {
    const holder: {
      __orcaE2eInlineChatProbe?: { readonly getSessionSubscriberCount: (s: string) => number }
    } = globalThis
    if (!holder.__orcaE2eInlineChatProbe) {
      throw new Error('__orcaE2eInlineChatProbe is unavailable in main process (--mode e2e)')
    }
    return holder.__orcaE2eInlineChatProbe.getSessionSubscriberCount(id)
  }, sessionId)
}

export const readPromptLedgerEntries = (logFile: string): AcpStubPromptLedgerEntry[] =>
  readAcpStubLedger(logFile).filter(
    (entry): entry is AcpStubPromptLedgerEntry => entry.event === 'prompt_received'
  )

export const rectFromBounds = (
  left: number,
  top: number,
  right: number,
  bottom: number
): GeometryRect => ({ left, top, right, bottom, width: right - left, height: bottom - top })

export const rectsIntersect = (a: GeometryRect, b: GeometryRect): boolean =>
  a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top

export async function readMonacoDecoratedLines(
  page: Page,
  editorSelector = '.monaco-editor'
): Promise<{ lines: number[]; texts: string[] }> {
  return page
    .locator(editorSelector)
    .first()
    .evaluate((root) => {
      const nums = Array.from(root.querySelectorAll<HTMLElement>('.line-numbers'))
        .map((el) => ({
          line: Number(el.textContent?.trim()),
          top: el.getBoundingClientRect().top
        }))
        .filter((entry) => Number.isInteger(entry.line) && entry.line > 0)
      const rows: { line: number; text: string }[] = []
      for (const viewLine of root.querySelectorAll<HTMLElement>('.view-lines .view-line')) {
        const spans = Array.from(
          viewLine.querySelectorAll<HTMLElement>(
            '.inline-chat-anchor-highlight, .inline-chat-anchor-highlight-active'
          )
        )
        if (spans.length === 0) {
          continue
        }
        const top = viewLine.getBoundingClientRect().top
        const matched = nums.find((entry) => Math.abs(entry.top - top) <= 2)
        if (matched) {
          const text = spans.map((s) => (s.textContent ?? '').replace(/\u00a0/g, ' ')).join('')
          rows.push({ line: matched.line, text })
        }
      }
      rows.sort((a, b) => a.line - b.line)
      return { lines: rows.map((r) => r.line), texts: rows.map((r) => r.text) }
    })
}

export const waitForNextSelectionChange = (page: Page): Promise<void> =>
  page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        document.addEventListener('selectionchange', () => resolve(), { once: true })
      })
  )

export const blockReadyFileExists = (blockReadyFile: string): boolean => existsSync(blockReadyFile)
