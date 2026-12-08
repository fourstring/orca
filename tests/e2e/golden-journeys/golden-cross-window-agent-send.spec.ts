import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { expect, type Page, type TestInfo } from '@stablyai/playwright-test'
import { test, waitForAuxiliaryPage } from '../desktop/electron-fixtures/orca-multi-window'
import {
  ensureTerminalVisible,
  waitForActiveWorktree,
  waitForSessionReady
} from '../desktop/renderer-probes/store'
import { waitForActivePanePtyId } from '../terminal/input/terminal'
import { getTerminalContent } from '../terminal/layout/terminal-pane-identity'
import { waitForActiveTerminalManager } from '../terminal/layout/terminal-pane-operations'
import { createTerminalTabFromMenu } from '../terminal/layout/terminal-tab-menu'
import { waitForPtyShellEcho } from '../terminal/lifecycle/terminal-pty-readiness'
import { dismissSetupScriptPrompts } from '../workspaces/sidebar/sidebar-setup-prompt'
import {
  activateGoldenWorktree,
  cleanupGoldenWorktree,
  createGoldenWorktree,
  GOLDEN_ADDED_LINE,
  GOLDEN_CHANGED_PATH,
  GOLDEN_REMOVED_LINE,
  seedGoldenSourceEdit
} from './golden-source-control'
import {
  configureGoldenStubAgent,
  getGoldenStubAgentLaunchEnv,
  launchGoldenStubAgentFromNewTab
} from './golden-stub-agent'

test.use({ launchEnv: getGoldenStubAgentLaunchEnv() })

const MODIFIED_DIFF_LINE_2 = 'export const diffModifiedSide = "MODIFIED_SIDE_CROSS_WINDOW_SEND"'

function screenshotOutputPath(testInfo: TestInfo, fileName: string): string {
  const customDir = process.env.ORCA_MW_GOLDEN_SCREENSHOT_DIR
  if (customDir) {
    mkdirSync(customDir, { recursive: true })
    return path.join(customDir, fileName)
  }
  return testInfo.outputPath(fileName)
}

async function selectLineAndOpenSendMenu(
  auxPage: Page,
  editorContainerSelector: string,
  targetLine: 'first' | 'second' = 'first'
): Promise<void> {
  const linesSurface = auxPage.locator(`${editorContainerSelector} .view-lines`).first()
  await expect(linesSurface).toBeVisible({ timeout: 20_000 })
  await linesSurface.click({ position: { x: 24, y: 10 } })
  await auxPage.keyboard.press('ControlOrMeta+Home')
  if (targetLine === 'second') {
    await auxPage.keyboard.press('ArrowDown')
  }
  await auxPage.keyboard.press('Shift+End')

  const sendActionButton = auxPage
    .locator('[data-slot="editor-selection-agent-bar"] [data-agent-selection-action="send"]')
    .first()
  await expect(sendActionButton).toBeVisible({ timeout: 10_000 })
  await sendActionButton.click()
  await expect(auxPage.locator('[data-slot="cross-window-agent-send-menu-content"]')).toBeVisible({
    timeout: 10_000
  })
}

async function dispatchSyntheticWorkspaceDropOnPrimaryTerminal(
  primaryPage: Page,
  payload: { filePath: string; ptyId: string; token: string; workspaceId: string }
): Promise<void> {
  await primaryPage.evaluate(({ filePath, ptyId, token, workspaceId }) => {
    const escapedPtyId = CSS.escape(ptyId)
    const target =
      document.querySelector<HTMLElement>(`[data-pty-id="${escapedPtyId}"] .xterm`) ??
      document.querySelector<HTMLElement>(`[data-pty-id="${escapedPtyId}"]`)
    if (!target) {
      throw new Error(`Primary terminal drop surface for PTY ${ptyId} is not mounted`)
    }
    const dataTransfer = new DataTransfer()
    dataTransfer.setData('application/x-orca-workspace-file-drag-token', token)
    dataTransfer.setData('text/x-orca-file-path', filePath)
    dataTransfer.setData(
      'application/x-orca-workspace-file-source',
      JSON.stringify({
        executionHostId: 'local',
        workspaceId,
        version: 1,
        token
      })
    )
    target.dispatchEvent(
      new DragEvent('drop', {
        bubbles: true,
        cancelable: true,
        dataTransfer
      })
    )
  }, payload)
}

test('@golden lists foreground and background agents across windows, delivers editor and diff selections, and verifies brokered drag tokens', async ({
  electronApp,
  multiWindowTrap,
  primaryPage,
  testRepoPath,
  registerPostElectronShutdownCleanup
}, testInfo) => {
  // Launching stub agents across two worktrees plus Monaco editor/diff mounting and shell PTY echo exceed the default timeout.
  test.setTimeout(180_000)

  const fgWorktree = createGoldenWorktree(testRepoPath, 'mw-send-fg')
  registerPostElectronShutdownCleanup(async () => cleanupGoldenWorktree(testRepoPath, fgWorktree))
  const bgWorktree = createGoldenWorktree(testRepoPath, 'mw-send-bg')
  registerPostElectronShutdownCleanup(async () => cleanupGoldenWorktree(testRepoPath, bgWorktree))

  seedGoldenSourceEdit(fgWorktree.worktreePath)
  appendFileSync(
    path.join(fgWorktree.worktreePath, GOLDEN_CHANGED_PATH),
    `${MODIFIED_DIFF_LINE_2}\n`
  )
  const forgedDropPath = path.join(fgWorktree.worktreePath, 'forged-token-secret.txt')
  const genuineDropPath = path.join(fgWorktree.worktreePath, 'genuine-broker-drop.txt')
  writeFileSync(forgedDropPath, 'forged\n')
  writeFileSync(genuineDropPath, 'genuine\n')

  await waitForSessionReady(primaryPage)
  await dismissSetupScriptPrompts(primaryPage)
  await configureGoldenStubAgent(primaryPage, { agentArgs: '--keyboard-protocol' })

  // Launch Stub Agent 1 in background workspace (bgWorktree).
  await activateGoldenWorktree(primaryPage, testRepoPath, bgWorktree.worktreePath)
  await ensureTerminalVisible(primaryPage)
  await launchGoldenStubAgentFromNewTab(primaryPage)

  // Activate foreground workspace (fgWorktree) so bgWorktree becomes a non-active background workspace, then launch Stub Agent 2.
  await activateGoldenWorktree(primaryPage, testRepoPath, fgWorktree.worktreePath)
  const fgWorktreeId = await waitForActiveWorktree(primaryPage)
  await ensureTerminalVisible(primaryPage)
  await launchGoldenStubAgentFromNewTab(primaryPage)

  // Initial store setup before detaching Right Sidebar.
  await primaryPage.evaluate(() => {
    const state = window.__store?.getState()
    state?.setRightSidebarTab('explorer')
    state?.setRightSidebarOpen(true)
  })

  await primaryPage.getByTestId('detach-right-sidebar-button').click()
  const auxPage = await waitForAuxiliaryPage(electronApp, {
    slot: 'right-sidebar',
    trap: multiWindowTrap
  })
  await expect(auxPage.locator('[data-orca-explorer-shell]')).toBeVisible({ timeout: 15_000 })

  // 1. Open src/index.ts in auxiliary MonacoEditor and verify background workspace Stub Agent is listed (closing M10).
  const auxExplorer = auxPage.locator('[data-orca-explorer-shell]')
  const srcRow = auxExplorer.locator('[data-file-explorer-row]').filter({
    has: auxPage.getByText('src', { exact: true })
  })
  await expect(srcRow).toBeVisible({ timeout: 15_000 })
  await srcRow.click()
  const indexRow = auxExplorer.locator('[data-file-explorer-row]').filter({
    has: auxPage.getByText('index.ts', { exact: true })
  })
  await expect(indexRow).toBeVisible({ timeout: 15_000 })
  await indexRow.click()
  await expect(
    auxPage.locator('.monaco-editor .view-line').filter({ hasText: GOLDEN_ADDED_LINE })
  ).toBeVisible({ timeout: 20_000 })

  await selectLineAndOpenSendMenu(
    auxPage,
    '[data-testid="auxiliary-editor-deck"] .monaco-editor',
    'first'
  )
  const menuRoot = auxPage.locator('[data-slot="cross-window-agent-send-menu-content"]')
  await expect(menuRoot).toContainText('Current workspace')
  await expect(menuRoot).toContainText('Other workspaces')
  const bgAgentOption = menuRoot.getByRole('option').filter({ hasText: bgWorktree.branchName })
  await expect(bgAgentOption).toBeVisible({ timeout: 15_000 })

  await auxPage.screenshot({
    path: screenshotOutputPath(testInfo, 'spec-b-aux-cross-window-send-menu.png')
  })
  await bgAgentOption.click()

  // 2. Open DiffViewer in auxiliary window, switch to side-by-side diff, and deliver original ((base)) to foreground agent & modified to background agent (closing M11 / M12).
  await auxPage.setViewportSize({ width: 1400, height: 820 })
  await auxPage.getByRole('button', { name: /Source Control/ }).click()
  const diffEntry = auxPage
    .locator('[data-testid="source-control-entry"]')
    .filter({ hasText: path.basename(GOLDEN_CHANGED_PATH) })
  await expect(diffEntry).toBeVisible({ timeout: 15_000 })
  await diffEntry.click()
  await expect(auxPage.locator('.monaco-diff-editor')).toBeVisible({ timeout: 20_000 })

  const sideBySideDiff = auxPage.locator('.monaco-diff-editor.side-by-side')
  if (!(await sideBySideDiff.isVisible())) {
    const toggleSideBySideButton = auxPage
      .locator('button:has(+ button[aria-label="Previous change"])')
      .first()
    await expect(toggleSideBySideButton).toBeVisible({ timeout: 10_000 })
    await toggleSideBySideButton.click()
  }
  await expect(sideBySideDiff).toBeVisible({ timeout: 15_000 })

  // Original side -> foreground agent (must carry `(base)` annotation!).
  await selectLineAndOpenSendMenu(auxPage, '.original-in-monaco-diff-editor', 'first')
  const fgAgentOption = auxPage
    .locator('[data-slot="cross-window-agent-send-menu-content"]')
    .getByRole('option')
    .filter({ hasNotText: bgWorktree.branchName })
    .first()
  await expect(fgAgentOption).toBeVisible()
  await fgAgentOption.click()

  await expect
    .poll(() => getTerminalContent(primaryPage), {
      timeout: 15_000,
      message: 'Foreground Stub Agent did not receive original-side (base) diff selection'
    })
    .toContain('GOLDEN_STUB_AGENT_SUBMITTED')
  const fgTerminalText = await getTerminalContent(primaryPage)
  expect(fgTerminalText).toContain('(base) src/index.ts:L1')
  expect(fgTerminalText).toContain(GOLDEN_REMOVED_LINE)

  // Modified side (line 2) -> background workspace agent (must carry path + line number without `(base)`).
  await selectLineAndOpenSendMenu(auxPage, '.modified-in-monaco-diff-editor', 'second')
  await auxPage
    .locator('[data-slot="cross-window-agent-send-menu-content"]')
    .getByRole('option')
    .filter({ hasText: bgWorktree.branchName })
    .click()

  // Switch primary window to bgWorktree via DOM to verify background Stub Agent received BOTH the editor L1 and diff modified-side L2 selections.
  const bgSidebarOption = primaryPage
    .locator('[role="option"]')
    .filter({ hasText: bgWorktree.branchName })
  await bgSidebarOption.click()
  await expect(bgSidebarOption).toHaveAttribute('aria-current', 'page', { timeout: 15_000 })
  await expect
    .poll(() => getTerminalContent(primaryPage), {
      timeout: 15_000,
      message: 'Background Stub Agent did not receive modified-side diff selection'
    })
    .toContain(MODIFIED_DIFF_LINE_2)
  const bgTerminalText = await getTerminalContent(primaryPage)
  expect(bgTerminalText).toContain('GOLDEN_STUB_AGENT_SUBMITTED')
  expect(bgTerminalText).toContain('src/index.ts:L1')
  expect(bgTerminalText).toContain(GOLDEN_ADDED_LINE)
  expect(bgTerminalText).toContain('src/index.ts:L2')
  expect(bgTerminalText).not.toContain('(base)')
  await primaryPage.screenshot({
    path: screenshotOutputPath(testInfo, 'spec-b-primary-agent-received.png')
  })

  // 3. Switch primary back to fgWorktree, open a shell terminal tab, and verify genuine vs forged cross-window drag tokens (closing M7).
  const fgSidebarOption = primaryPage
    .locator('[role="option"]')
    .filter({ hasText: fgWorktree.branchName })
  await fgSidebarOption.click()
  await expect(fgSidebarOption).toHaveAttribute('aria-current', 'page', { timeout: 15_000 })

  await createTerminalTabFromMenu(primaryPage)
  await waitForActiveTerminalManager(primaryPage, 30_000)
  const shellPtyId = await waitForActivePanePtyId(primaryPage)
  await waitForPtyShellEcho(primaryPage, shellPtyId, 15_000)

  // Mint a genuine token from auxiliary window via main-process WorkspaceDragTokenBroker and wait for sync to primary.
  const syncedTokensHandle = await primaryPage.evaluateHandle(() => {
    const seen: string[] = []
    const unsubscribe = window.api.windows.onDragTokensSynced((tokens) => {
      for (const entry of tokens) {
        seen.push(entry.token)
      }
    })
    return { seen, unsubscribe }
  })
  const issuedToken = await auxPage.evaluate(async () => window.api.windows.issueDragToken())
  expect(issuedToken).not.toBeNull()
  expect(typeof issuedToken?.token).toBe('string')
  try {
    await expect
      .poll(() => syncedTokensHandle.evaluate((state) => state.seen), {
        timeout: 10_000,
        message: 'Timed out waiting for issued drag token to sync to primary window'
      })
      .toContain(issuedToken!.token)
  } finally {
    await syncedTokensHandle.evaluate((state) => state.unsubscribe())
    await syncedTokensHandle.dispose()
  }

  // Forged token must be rejected across a bounded negative poll window before the genuine drop is dispatched.
  await dispatchSyntheticWorkspaceDropOnPrimaryTerminal(primaryPage, {
    filePath: forgedDropPath,
    ptyId: shellPtyId,
    token: 'forged-drag-token-00000000',
    workspaceId: fgWorktreeId
  })
  let sawForgedBeforeGenuine = false
  const forgedWindowDeadline = performance.now() + 400
  await expect
    .poll(
      async () => {
        const text = await getTerminalContent(primaryPage)
        if (text.includes('forged-token-secret.txt')) {
          sawForgedBeforeGenuine = true
          return 'forged'
        }
        return performance.now() >= forgedWindowDeadline ? 'clean' : 'watching'
      },
      {
        timeout: 5_000,
        intervals: [100, 150, 150],
        message: 'Bounded negative poll for forged drag token rejection did not settle'
      }
    )
    .not.toBe('watching')
  expect(sawForgedBeforeGenuine).toBe(false)

  // Genuine brokered token must insert the path into the active primary shell terminal.
  await dispatchSyntheticWorkspaceDropOnPrimaryTerminal(primaryPage, {
    filePath: genuineDropPath,
    ptyId: shellPtyId,
    token: issuedToken!.token,
    workspaceId: fgWorktreeId
  })

  await expect
    .poll(() => getTerminalContent(primaryPage), {
      timeout: 15_000,
      message: 'Genuine brokered drag token drop did not insert path into primary terminal'
    })
    .toContain('genuine-broker-drop.txt')
  expect(await getTerminalContent(primaryPage)).not.toContain('forged-token-secret.txt')
})
