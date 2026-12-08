import { mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import {
  expect,
  type ElectronApplication,
  type Page,
  type TestInfo
} from '@stablyai/playwright-test'
import { test } from '../desktop/electron-fixtures/orca-app'
import {
  attachRepoAndOpenTerminal,
  createMultiWindowRestartSession
} from '../desktop/electron-fixtures/orca-restart'
import { ensureTerminalVisible, waitForSessionReady } from '../desktop/renderer-probes/store'
import { dismissSetupScriptPrompts } from '../workspaces/sidebar/sidebar-setup-prompt'
import {
  activateGoldenWorktree,
  cleanupGoldenWorktree,
  createGoldenWorktree,
  GOLDEN_CHANGED_PATH
} from './golden-source-control'
import {
  configureGoldenStubAgent,
  getGoldenStubAgentLaunchEnv,
  launchGoldenStubAgentFromNewTab
} from './golden-stub-agent'

const DRAFT_BEFORE_REDOCK = 'export const auxDraftBeforeRedock = "SURVIVES_CANCEL_AND_REDOCK"'
const DRAFT_ACROSS_RESTART = 'export const auxPinnedDraft = "RESTORED_ACROSS_MULTI_WINDOW_RESTART"'

function screenshotOutputPath(testInfo: TestInfo, fileName: string): string {
  const customDir = process.env.ORCA_MW_GOLDEN_SCREENSHOT_DIR
  if (customDir) {
    mkdirSync(customDir, { recursive: true })
    return path.join(customDir, fileName)
  }
  return testInfo.outputPath(fileName)
}

async function openIndexTsInExplorerAndTypeDraft(page: Page, draftLine: string): Promise<void> {
  const explorer = page.locator('[data-orca-explorer-shell]')
  await expect(explorer).toBeVisible({ timeout: 15_000 })
  const indexRow = explorer.locator('[data-file-explorer-row]').filter({
    has: page.getByText('index.ts', { exact: true })
  })
  if (!(await indexRow.isVisible())) {
    const srcRow = explorer.locator('[data-file-explorer-row]').filter({
      has: page.getByText('src', { exact: true })
    })
    await expect(srcRow).toBeVisible({ timeout: 15_000 })
    await srcRow.click()
  }
  await expect(indexRow).toBeVisible({ timeout: 15_000 })
  await indexRow.click()

  const editorLines = page.locator('.monaco-editor .view-lines').first()
  await expect(editorLines).toBeVisible({ timeout: 20_000 })
  await editorLines.click({ position: { x: 24, y: 10 } })
  await page.keyboard.press('ControlOrMeta+End')
  await page.keyboard.press('Enter')
  await page.keyboard.type(draftLine)
  await expect(page.locator('.monaco-editor').first()).toContainText(draftLine, {
    timeout: 10_000
  })
}

test('@golden preserves auxiliary dirty draft on cancelled primary close, adopts draft on Re-dock, and restores Pin + dirty draft across graceful restart', async ({
  testRepoPath
}, testInfo) => {
  // Two full Electron launches with PTY startup, Monaco editing, Re-dock adoption, and graceful persistence restart exceed default timeout.
  test.setTimeout(240_000)

  const ws1 = createGoldenWorktree(testRepoPath, 'mw-restart-ws1')
  const ws2 = createGoldenWorktree(testRepoPath, 'mw-restart-ws2')
  const session = createMultiWindowRestartSession(testInfo, getGoldenStubAgentLaunchEnv())
  let currentApp: ElectronApplication | undefined

  try {
    const firstLaunch = await session.launch()
    currentApp = firstLaunch.app
    const primaryPage = firstLaunch.page

    await attachRepoAndOpenTerminal(primaryPage, testRepoPath)
    await waitForSessionReady(primaryPage)
    await dismissSetupScriptPrompts(primaryPage)

    await activateGoldenWorktree(primaryPage, testRepoPath, ws2.worktreePath)
    await activateGoldenWorktree(primaryPage, testRepoPath, ws1.worktreePath)

    // Launch a live foreground process in the primary terminal so primary window close prompts "Close Window?".
    await configureGoldenStubAgent(primaryPage)
    await ensureTerminalVisible(primaryPage)
    await launchGoldenStubAgentFromNewTab(primaryPage)

    await primaryPage.evaluate(() => {
      const state = window.__store?.getState()
      state?.setRightSidebarTab('explorer')
      state?.setRightSidebarOpen(true)
    })

    // 1. Detach Right Sidebar and create an unsaved dirty draft in the auxiliary window.
    await primaryPage.getByTestId('detach-right-sidebar-button').click()
    const auxPage = await session.waitForAuxiliaryPage(currentApp, { slot: 'right-sidebar' })
    await openIndexTsInExplorerAndTypeDraft(auxPage, DRAFT_BEFORE_REDOCK)

    const ws1IndexDiskPath = path.join(ws1.worktreePath, GOLDEN_CHANGED_PATH)
    expect(readFileSync(ws1IndexDiskPath, 'utf8')).not.toContain(DRAFT_BEFORE_REDOCK)

    // 2. Request primary window close and click "Cancel" -> auxiliary window stays open with dirty draft intact.
    const primaryBw = await currentApp.browserWindow(primaryPage)
    await primaryBw.evaluate((bw) => bw.close())

    const closeDialog = primaryPage.getByRole('dialog', { name: 'Close Window?' })
    await expect(closeDialog).toBeVisible({ timeout: 15_000 })
    await closeDialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(closeDialog).toBeHidden({ timeout: 10_000 })

    expect(auxPage.isClosed()).toBe(false)
    await expect(auxPage.getByTestId('auxiliary-editor-deck')).toBeVisible()
    await expect(auxPage.locator('.monaco-editor').first()).toContainText(DRAFT_BEFORE_REDOCK)

    // 3. Click Re-dock -> primary adopts & opens dirty draft tab, inline Right Sidebar re-docks, auxiliary closes.
    await auxPage.getByTestId('auxiliary-redock-button').click()
    await expect
      .poll(() => auxPage.isClosed(), {
        timeout: 15_000,
        message: 'Auxiliary window did not close after Re-dock'
      })
      .toBe(true)

    await expect(primaryPage.getByTestId('detach-right-sidebar-button')).toBeVisible({
      timeout: 15_000
    })
    await expect(primaryPage.locator('[data-orca-explorer-shell]')).toBeVisible({ timeout: 15_000 })
    await expect(primaryPage.locator('.monaco-editor').first()).toContainText(DRAFT_BEFORE_REDOCK, {
      timeout: 20_000
    })
    expect(readFileSync(ws1IndexDiskPath, 'utf8')).not.toContain(DRAFT_BEFORE_REDOCK)

    // Save the adopted primary draft so primary has no unsaved beforeunload veto during the subsequent restart step.
    await primaryPage
      .locator('.monaco-editor .view-lines')
      .first()
      .click({
        position: { x: 24, y: 10 }
      })
    await primaryPage.keyboard.press('ControlOrMeta+S')
    await expect
      .poll(() => readFileSync(ws1IndexDiskPath, 'utf8'), { timeout: 10_000 })
      .toContain(DRAFT_BEFORE_REDOCK)

    // 4. Switch to ws2, detach again, toggle Pin mode, switch primary back to ws1, create a new dirty draft in Pin mode, and restart!
    const ws2PrimaryOption = primaryPage.locator('[role="option"]').filter({
      hasText: ws2.branchName
    })
    await ws2PrimaryOption.click()
    await expect(ws2PrimaryOption).toHaveAttribute('aria-current', 'page', { timeout: 15_000 })

    await primaryPage.getByTestId('detach-right-sidebar-button').click()
    const pinnedAuxPage = await session.waitForAuxiliaryPage(currentApp, { slot: 'right-sidebar' })

    const pinPill = pinnedAuxPage.getByTestId('auxiliary-workspace-binding-pill')
    await expect(pinPill).toHaveAttribute('data-binding-mode', 'follow')
    await pinPill.click()
    await expect(pinPill).toHaveAttribute('data-binding-mode', 'pin')

    const ws1PrimaryOption = primaryPage.locator('[role="option"]').filter({
      hasText: ws1.branchName
    })
    await ws1PrimaryOption.click()
    await expect(ws1PrimaryOption).toHaveAttribute('aria-current', 'page', { timeout: 15_000 })
    await expect(pinnedAuxPage.locator('[data-slot="auxiliary-titlebar-strip"]')).toContainText(
      ws2.branchName
    )

    await openIndexTsInExplorerAndTypeDraft(pinnedAuxPage, DRAFT_ACROSS_RESTART)
    const ws2IndexDiskPath = path.join(ws2.worktreePath, GOLDEN_CHANGED_PATH)
    expect(readFileSync(ws2IndexDiskPath, 'utf8')).not.toContain(DRAFT_ACROSS_RESTART)

    // Graceful close enforces < 10s close budget and zero trust/pageerror violations.
    await session.close(currentApp)
    currentApp = undefined

    // 5. Relaunch and verify dual-window topology, Pin binding on ws2, and unsaved dirty draft restoration (closing H6 & H3).
    const secondLaunch = await session.launch()
    currentApp = secondLaunch.app
    const restoredPrimary = await session.getPrimaryPage(currentApp)
    const restoredAux = await session.waitForAuxiliaryPage(currentApp, { slot: 'right-sidebar' })

    await waitForSessionReady(restoredPrimary)
    await expect(restoredPrimary.locator('[data-right-sidebar-open]')).toHaveCount(0)
    await expect(restoredPrimary.locator('[role="option"][aria-current="page"]')).toContainText(
      ws1.branchName,
      { timeout: 20_000 }
    )

    await expect(restoredAux.getByTestId('auxiliary-surface-slot')).toBeVisible({ timeout: 20_000 })
    await expect(restoredAux.getByTestId('auxiliary-editor-deck')).toBeVisible({ timeout: 20_000 })
    const restoredPinPill = restoredAux.getByTestId('auxiliary-workspace-binding-pill')
    await expect(restoredPinPill).toHaveAttribute('data-binding-mode', 'pin', { timeout: 15_000 })
    await expect(restoredPinPill).toHaveAttribute('aria-pressed', 'true')
    await expect(restoredAux.locator('[data-slot="auxiliary-titlebar-strip"]')).toContainText(
      ws2.branchName
    )
    await expect(restoredAux.locator('.monaco-editor').first()).toContainText(
      DRAFT_ACROSS_RESTART,
      { timeout: 25_000 }
    )
    expect(readFileSync(ws2IndexDiskPath, 'utf8')).not.toContain(DRAFT_ACROSS_RESTART)

    await Promise.all([
      restoredPrimary.screenshot({
        path: screenshotOutputPath(testInfo, 'spec-c-restored-primary.png')
      }),
      restoredAux.screenshot({
        path: screenshotOutputPath(testInfo, 'spec-c-restored-auxiliary-pinned-draft.png')
      })
    ])
  } finally {
    await session.dispose(currentApp)
    cleanupGoldenWorktree(testRepoPath, ws1)
    cleanupGoldenWorktree(testRepoPath, ws2)
  }
})
