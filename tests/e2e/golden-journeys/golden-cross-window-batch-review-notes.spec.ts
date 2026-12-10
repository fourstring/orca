import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { expect, type Page, type TestInfo } from '@stablyai/playwright-test'
import { test, waitForAuxiliaryPage } from '../desktop/electron-fixtures/orca-multi-window'
import {
  ensureTerminalVisible,
  getWorktreeTabs,
  waitForActiveWorktree,
  waitForSessionReady
} from '../desktop/renderer-probes/store'
import { getTerminalContent } from '../terminal/layout/terminal-pane-identity'
import { waitForTerminalOutput } from '../terminal/layout/terminal-pane-operations'
import { dismissSetupScriptPrompts } from '../workspaces/sidebar/sidebar-setup-prompt'
import {
  activateGoldenWorktree,
  cleanupGoldenWorktree,
  createGoldenWorktree,
  GOLDEN_ADDED_LINE,
  GOLDEN_CHANGED_PATH,
  seedGoldenSourceEdit
} from './golden-source-control'
import {
  configureGoldenStubAgent,
  getGoldenStubAgentLaunchEnv,
  GOLDEN_STUB_READY_MARKER,
  launchGoldenStubAgentFromNewTab
} from './golden-stub-agent'

test.use({ launchEnv: getGoldenStubAgentLaunchEnv() })

const MODIFIED_DIFF_LINE_2 = 'export const diffModifiedSide = "BATCH_REVIEW_NOTES_LINE_2"'
const NOTE_1 = 'Cross-window review note 1: rename hello constant'
const NOTE_2 = 'Cross-window review note 2: add export JSDoc'
const NOTE_3 = 'Cross-window review note 3: route to background agent'
const NOTE_4 = 'Cross-window review note 4: launch new primary agent'
const CODE_FILE_REL_PATH = 'src/code-editor-review-target.ts'
const CODE_LINE_1 = 'export function computeScore(value: number): number {'
const CODE_LINE_2 = '  return value * 2'
const CODE_NOTE_1 = 'Code editor review note 1: guard NaN input'
const CODE_NOTE_2 = 'Code editor review note 2: extract multiplier constant'

function screenshotOutputPath(testInfo: TestInfo, fileName: string): string {
  const customDir = process.env.ORCA_MW_GOLDEN_SCREENSHOT_DIR
  if (customDir) {
    mkdirSync(customDir, { recursive: true })
    return path.join(customDir, fileName)
  }
  return testInfo.outputPath(fileName)
}

async function addEditorLineComment(
  auxPage: Page,
  editorSelector: string,
  lineText: string,
  noteBody: string,
  submitVia: 'button' | 'enter' = 'button'
): Promise<void> {
  const editorSurface = auxPage.locator(editorSelector).first()
  const targetLine = editorSurface.locator('.view-line').filter({ hasText: lineText }).first()
  await expect(targetLine).toBeVisible({ timeout: 20_000 })
  await targetLine.hover({ position: { x: 24, y: 8 } })

  const addButton = editorSurface.locator('.orca-diff-comment-add-btn').first()
  await expect(addButton).toBeVisible({ timeout: 10_000 })
  await addButton.click()

  const draftCard = auxPage.locator('.orca-diff-comment-draft-card').first()
  await expect(draftCard).toBeVisible({ timeout: 10_000 })
  const textarea = draftCard.locator('textarea').first()
  await expect(textarea).toBeFocused({ timeout: 5_000 })
  await textarea.fill(noteBody)
  await (submitVia === 'enter'
    ? textarea.press('Enter')
    : // Monaco view-zone containers are aria-hidden, so target the button attribute directly.
      draftCard.locator('button[aria-label="Add note"]').click())

  await expect(draftCard).toHaveCount(0, { timeout: 10_000 })
  await expect(auxPage.getByText(noteBody)).toBeVisible({ timeout: 10_000 })
}

async function readWorktreeDiffCommentBodies(page: Page, worktreeId: string): Promise<string[]> {
  return page.evaluate((targetWorktreeId) => {
    const state = window.__store?.getState()
    if (!state) {
      return []
    }
    for (const worktrees of Object.values(state.worktreesByRepo)) {
      const match = worktrees.find((wt) => wt.id === targetWorktreeId)
      if (match) {
        return (match.diffComments ?? []).map((comment) => comment.body)
      }
    }
    return []
  }, worktreeId)
}

async function openThisFileSubmenu(auxPage: Page): Promise<void> {
  const thisFileTrigger = auxPage.getByRole('menuitem', { name: /^This file/ }).first()
  await expect(thisFileTrigger).toBeVisible({ timeout: 10_000 })
  await thisFileTrigger.hover()
}

test('@golden creates inline diff line comments in detached auxiliary window, syncs diffComments across windows, and batch-sends notes to running or newly launched primary agents', async ({
  electronApp,
  multiWindowTrap,
  primaryPage,
  testRepoPath,
  registerPostElectronShutdownCleanup
}, testInfo) => {
  // Multi-window detach, two seeded worktrees, Monaco diff/code comments, and launching stub agents exceed the default timeout.
  test.setTimeout(180_000)

  const fgWorktree = createGoldenWorktree(testRepoPath, 'mw-notes-fg')
  registerPostElectronShutdownCleanup(async () => cleanupGoldenWorktree(testRepoPath, fgWorktree))
  const bgWorktree = createGoldenWorktree(testRepoPath, 'mw-notes-bg')
  registerPostElectronShutdownCleanup(async () => cleanupGoldenWorktree(testRepoPath, bgWorktree))

  seedGoldenSourceEdit(fgWorktree.worktreePath)
  appendFileSync(
    path.join(fgWorktree.worktreePath, GOLDEN_CHANGED_PATH),
    `${MODIFIED_DIFF_LINE_2}\n`
  )
  const codeFileAbsPath = path.join(fgWorktree.worktreePath, CODE_FILE_REL_PATH)
  mkdirSync(path.dirname(codeFileAbsPath), { recursive: true })
  writeFileSync(codeFileAbsPath, `${CODE_LINE_1}\n${CODE_LINE_2}\n}\n`, 'utf8')

  await waitForSessionReady(primaryPage)
  await dismissSetupScriptPrompts(primaryPage)
  await configureGoldenStubAgent(primaryPage, { agentArgs: '--keyboard-protocol' })

  await activateGoldenWorktree(primaryPage, testRepoPath, bgWorktree.worktreePath)
  await ensureTerminalVisible(primaryPage)
  await launchGoldenStubAgentFromNewTab(primaryPage)

  await activateGoldenWorktree(primaryPage, testRepoPath, fgWorktree.worktreePath)
  const fgWorktreeId = await waitForActiveWorktree(primaryPage)
  await ensureTerminalVisible(primaryPage)
  await launchGoldenStubAgentFromNewTab(primaryPage)

  await primaryPage.evaluate(() => {
    const state = window.__store?.getState()
    state?.setRightSidebarTab('source-control')
    state?.setRightSidebarOpen(true)
  })

  await primaryPage.getByTestId('detach-right-sidebar-button').click()
  const auxPage = await waitForAuxiliaryPage(electronApp, {
    slot: 'right-sidebar',
    trap: multiWindowTrap
  })

  const diffEntry = auxPage
    .locator('[data-testid="source-control-entry"]')
    .filter({ hasText: path.basename(GOLDEN_CHANGED_PATH) })
  await expect(diffEntry).toBeVisible({ timeout: 20_000 })
  await diffEntry.click()
  await expect(auxPage.locator('.monaco-diff-editor')).toBeVisible({ timeout: 20_000 })
  await expect(
    auxPage
      .locator('.modified-in-monaco-diff-editor .view-line')
      .filter({ hasText: GOLDEN_ADDED_LINE })
  ).toBeVisible({ timeout: 20_000 })

  // 1. Add two inline diff comments in the detached auxiliary window.
  await addEditorLineComment(
    auxPage,
    '.modified-in-monaco-diff-editor',
    GOLDEN_ADDED_LINE,
    NOTE_1,
    'button'
  )
  await addEditorLineComment(
    auxPage,
    '.modified-in-monaco-diff-editor',
    MODIFIED_DIFF_LINE_2,
    NOTE_2,
    'enter'
  )

  // Verify live cross-window diffComments sync into the primary window store.
  await expect
    .poll(() => readWorktreeDiffCommentBodies(primaryPage, fgWorktreeId), {
      timeout: 15_000,
      message: 'Primary window did not receive synced diffComments from detached auxiliary window'
    })
    .toEqual([NOTE_1, NOTE_2])

  // 2. Open "Send 2 notes" batch menu in detached auxiliary window and verify foreground + background primary agents.
  const sendTwoButton = auxPage.getByRole('button', { name: 'Send 2 notes to an agent' })
  await expect(sendTwoButton).toBeVisible({ timeout: 15_000 })
  await sendTwoButton.click()
  await openThisFileSubmenu(auxPage)

  const fgMenuTarget = auxPage
    .locator('[data-cross-window-notes-target]')
    .filter({ hasNotText: bgWorktree.branchName })
    .first()
  const bgMenuTarget = auxPage
    .locator('[data-cross-window-notes-target]')
    .filter({ hasText: bgWorktree.branchName })
    .first()
  await expect(fgMenuTarget).toBeVisible({ timeout: 15_000 })
  await expect(bgMenuTarget).toBeVisible({ timeout: 15_000 })
  await expect(auxPage.getByText('Other workspaces', { exact: true })).toBeVisible()
  await expect(auxPage.getByText('New agent', { exact: true })).toBeVisible()

  await auxPage.screenshot({
    path: screenshotOutputPath(testInfo, 'batch-notes-aux-send-menu.png')
  })

  // Batch-deliver both comments to the foreground primary agent.
  await fgMenuTarget.click()

  await expect
    .poll(
      async () => {
        const text = await getTerminalContent(primaryPage)
        return text.includes('GOLDEN_STUB_AGENT_SUBMITTED') && text.includes(NOTE_2) ? text : ''
      },
      {
        timeout: 20_000,
        message: 'Foreground Stub Agent did not receive batched review notes from detached window'
      }
    )
    .toContain(NOTE_1)
  const fgTerminalText = await getTerminalContent(primaryPage)
  expect(fgTerminalText).toContain('GOLDEN_STUB_AGENT_SUBMITTED')
  expect(fgTerminalText).toContain(NOTE_1)
  expect(fgTerminalText).toContain(NOTE_2)

  // Delivered notes must clear in both auxiliary and primary stores.
  await expect(sendTwoButton).toHaveCount(0, { timeout: 15_000 })
  await expect
    .poll(() => readWorktreeDiffCommentBodies(primaryPage, fgWorktreeId), {
      timeout: 15_000,
      message: 'Primary window did not clear delivered diffComments after auxiliary batch send'
    })
    .toEqual([])

  await primaryPage.screenshot({
    path: screenshotOutputPath(testInfo, 'batch-notes-primary-received.png')
  })

  // 3. Add a note and send it cross-window to the background workspace agent ("Other workspaces").
  await addEditorLineComment(auxPage, '.modified-in-monaco-diff-editor', GOLDEN_ADDED_LINE, NOTE_3)
  const sendOneButton = auxPage.getByRole('button', { name: 'Send 1 note to an agent' })
  await expect(sendOneButton).toBeVisible({ timeout: 15_000 })
  await sendOneButton.click()
  await openThisFileSubmenu(auxPage)

  const bgTargetForNote3 = auxPage
    .locator('[data-cross-window-notes-target]')
    .filter({ hasText: bgWorktree.branchName })
    .first()
  await expect(bgTargetForNote3).toBeVisible({ timeout: 15_000 })
  await bgTargetForNote3.click()

  await expect(sendOneButton).toHaveCount(0, { timeout: 15_000 })
  const bgSidebarOption = primaryPage
    .locator('[role="option"]')
    .filter({ hasText: bgWorktree.branchName })
  await bgSidebarOption.click()
  await expect(bgSidebarOption).toHaveAttribute('aria-current', 'page', { timeout: 15_000 })
  await expect
    .poll(
      async () => {
        const text = await getTerminalContent(primaryPage)
        return text.includes('GOLDEN_STUB_AGENT_SUBMITTED') && text.includes(NOTE_3) ? text : ''
      },
      {
        timeout: 20_000,
        message: 'Background Stub Agent did not receive cross-window review note'
      }
    )
    .toContain(NOTE_3)

  // 4. Switch primary back to fgWorktree, add a note, and launch a New Agent in primary from the detached window.
  await configureGoldenStubAgent(primaryPage, {
    agent: 'grok',
    agentArgs: '--keyboard-protocol --grok'
  })
  const fgSidebarOption = primaryPage
    .locator('[role="option"]')
    .filter({ hasText: fgWorktree.branchName })
  await fgSidebarOption.click()
  await expect(fgSidebarOption).toHaveAttribute('aria-current', 'page', { timeout: 15_000 })

  const primaryTabsBefore = (await getWorktreeTabs(primaryPage, fgWorktreeId)).length
  await addEditorLineComment(
    auxPage,
    '.modified-in-monaco-diff-editor',
    MODIFIED_DIFF_LINE_2,
    NOTE_4
  )
  await expect(sendOneButton).toBeVisible({ timeout: 15_000 })
  await sendOneButton.click()
  await openThisFileSubmenu(auxPage)

  const newGrokMenuItem = auxPage
    .locator('[role="menuitem"]:not([data-cross-window-notes-target])')
    .filter({ hasText: /^Grok(?:\s|$)/i })
    .first()
  await expect(newGrokMenuItem).toBeVisible({ timeout: 15_000 })
  await newGrokMenuItem.click()

  await expect
    .poll(async () => (await getWorktreeTabs(primaryPage, fgWorktreeId)).length, {
      timeout: 20_000,
      message:
        'Clicking New agent in detached Send notes menu did not spawn a tab in primary window'
    })
    .toBe(primaryTabsBefore + 1)
  await waitForTerminalOutput(primaryPage, GOLDEN_STUB_READY_MARKER, 20_000)
  await expect
    .poll(
      async () => {
        const text = await getTerminalContent(primaryPage)
        return text.includes('GOLDEN_STUB_AGENT_SUBMITTED') && text.includes(NOTE_4) ? text : ''
      },
      {
        timeout: 25_000,
        message:
          'Newly launched primary agent did not receive review note prompt from detached window'
      }
    )
    .toContain(NOTE_4)
  expect(await getTerminalContent(primaryPage)).toContain('GOLDEN_STUB_AGENT_SUBMITTED')
  await expect(sendOneButton).toHaveCount(0, { timeout: 15_000 })
  await expect(auxPage.getByRole('button', { name: 'Sending…' })).toHaveCount(0, {
    timeout: 15_000
  })
  await expect
    .poll(() => readWorktreeDiffCommentBodies(primaryPage, fgWorktreeId), {
      timeout: 15_000,
      message: 'Delivered note did not clear from primary store after cross-window New agent launch'
    })
    .toEqual([])
  await expect(auxPage.locator('.xterm')).toHaveCount(0)

  // 5. Open a plain code editor file in the detached window, add two inline line comments, and batch-send to primary.
  await auxPage.evaluate(
    ({ absPath, relPath, wtId }) => {
      window.__store?.getState().openFile({
        filePath: absPath,
        relativePath: relPath,
        worktreeId: wtId,
        language: 'typescript',
        mode: 'edit'
      })
    },
    { absPath: codeFileAbsPath, relPath: CODE_FILE_REL_PATH, wtId: fgWorktreeId }
  )
  await expect(auxPage.locator('.monaco-diff-editor')).toHaveCount(0, { timeout: 15_000 })
  await addEditorLineComment(auxPage, '.monaco-editor', CODE_LINE_1, CODE_NOTE_1, 'enter')
  await addEditorLineComment(auxPage, '.monaco-editor', CODE_LINE_2, CODE_NOTE_2, 'button')
  await expect
    .poll(() => readWorktreeDiffCommentBodies(primaryPage, fgWorktreeId), {
      timeout: 15_000,
      message: 'Primary window did not receive synced code-editor comments from auxiliary window'
    })
    .toEqual([CODE_NOTE_1, CODE_NOTE_2])

  await expect(sendTwoButton).toBeVisible({ timeout: 15_000 })
  await auxPage.screenshot({
    path: screenshotOutputPath(testInfo, 'code-editor-aux-notes.png')
  })
  await sendTwoButton.click()
  await openThisFileSubmenu(auxPage)

  const fgTargetForCodeNotes = auxPage
    .locator('[data-cross-window-notes-target]')
    .filter({ hasNotText: bgWorktree.branchName })
    .first()
  await expect(fgTargetForCodeNotes).toBeVisible({ timeout: 15_000 })
  await fgTargetForCodeNotes.click()

  await expect
    .poll(
      async () => {
        const text = await getTerminalContent(primaryPage)
        return text.includes(CODE_NOTE_1) && text.includes(CODE_NOTE_2) ? text : ''
      },
      {
        timeout: 20_000,
        message: 'Primary agent did not receive batched code-editor notes from detached window'
      }
    )
    .toContain(CODE_FILE_REL_PATH)
  await expect(sendTwoButton).toHaveCount(0, { timeout: 15_000 })
  await expect
    .poll(() => readWorktreeDiffCommentBodies(primaryPage, fgWorktreeId), {
      timeout: 15_000,
      message: 'Delivered code-editor notes did not clear from primary store'
    })
    .toEqual([])
})
