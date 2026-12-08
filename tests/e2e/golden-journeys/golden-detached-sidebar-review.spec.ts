import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { expect, type Page, type TestInfo } from '@stablyai/playwright-test'
import { test, waitForAuxiliaryPage } from '../desktop/electron-fixtures/orca-multi-window'
import { dismissSetupScriptPrompts } from '../workspaces/sidebar/sidebar-setup-prompt'
import { waitForSessionReady } from '../desktop/renderer-probes/store'
import {
  activateGoldenWorktree,
  cleanupGoldenWorktree,
  createGoldenWorktree,
  GOLDEN_ADDED_LINE,
  GOLDEN_CHANGED_PATH,
  GOLDEN_REMOVED_LINE,
  seedGoldenSourceEdit
} from './golden-source-control'

const WS2_ADDED_LINE = 'export const hello = "pinned auxiliary workspace two"'

test.use({ seedTestPlugin: true })

function screenshotOutputPath(testInfo: TestInfo, fileName: string): string {
  const customDir = process.env.ORCA_MW_GOLDEN_SCREENSHOT_DIR
  if (customDir) {
    mkdirSync(customDir, { recursive: true })
    return path.join(customDir, fileName)
  }
  return testInfo.outputPath(fileName)
}

async function openPluginPanelInAuxiliarySidebar(page: Page, panelTitle: string): Promise<void> {
  const escaped = panelTitle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const namePattern = new RegExp(`(?::\\s*|^)${escaped}$`)
  const directTab = page.getByRole('button', { name: namePattern }).first()
  if (await directTab.isVisible()) {
    await directTab.click()
    return
  }
  const moreButton = page.getByRole('button', { name: /^More sidebar tabs/ })
  await expect(moreButton).toBeVisible({ timeout: 10_000 })
  await moreButton.click()
  const overflowItem = page
    .getByRole('menuitem', { name: namePattern })
    .or(page.getByRole('menuitemradio', { name: namePattern }))
    .first()
  await expect(overflowItem).toBeVisible({ timeout: 10_000 })
  await overflowItem.click()
}

test('@golden detaches Right Sidebar, expands on diff open, follows/pins workspaces, routes global search, and enforces plugin-only webviews', async ({
  electronApp,
  multiWindowTrap,
  primaryPage,
  seededTestPlugin,
  testRepoPath,
  registerPostElectronShutdownCleanup
}, testInfo) => {
  // Multi-window detach, two seeded worktrees, Monaco diff load, and isolated plugin webview startup exceed the single-page default.
  test.setTimeout(180_000)
  expect(seededTestPlugin).not.toBeNull()

  const ws1 = createGoldenWorktree(testRepoPath, 'mw-review-ws1')
  registerPostElectronShutdownCleanup(async () => cleanupGoldenWorktree(testRepoPath, ws1))
  const ws2 = createGoldenWorktree(testRepoPath, 'mw-review-ws2')
  registerPostElectronShutdownCleanup(async () => cleanupGoldenWorktree(testRepoPath, ws2))

  seedGoldenSourceEdit(ws1.worktreePath)
  const ws2IndexPath = path.join(ws2.worktreePath, GOLDEN_CHANGED_PATH)
  writeFileSync(
    ws2IndexPath,
    readFileSync(ws2IndexPath, 'utf8').replace(GOLDEN_REMOVED_LINE, WS2_ADDED_LINE)
  )

  await waitForSessionReady(primaryPage)
  await dismissSetupScriptPrompts(primaryPage)
  await activateGoldenWorktree(primaryPage, testRepoPath, ws2.worktreePath)
  await activateGoldenWorktree(primaryPage, testRepoPath, ws1.worktreePath)

  // Initial store setup only: ensure Right Sidebar starts docked on Explorer before UI interaction.
  await primaryPage.evaluate(() => {
    const state = window.__store?.getState()
    state?.setRightSidebarTab('explorer')
    state?.setRightSidebarOpen(true)
  })

  const detachButton = primaryPage.getByTestId('detach-right-sidebar-button')
  await expect(detachButton).toBeVisible({ timeout: 15_000 })
  await detachButton.click()

  await expect(primaryPage.locator('[data-right-sidebar-open]')).toHaveCount(0)
  await expect(detachButton).toHaveCount(0)

  const auxPage = await waitForAuxiliaryPage(electronApp, {
    slot: 'right-sidebar',
    trap: multiWindowTrap
  })
  await expect(auxPage.getByTestId('auxiliary-surface-slot')).toBeVisible({ timeout: 15_000 })
  await expect(auxPage.locator('[data-orca-explorer-shell]')).toBeVisible({ timeout: 15_000 })

  const auxWindowHandle = await electronApp.browserWindow(auxPage)
  const auxBrowserWindowId = await auxWindowHandle.evaluate((bw) => bw.id)
  const initialBoundsMetrics = await electronApp.evaluate(({ BrowserWindow, screen }, winId) => {
    const win = BrowserWindow.fromId(winId)
    if (!win || win.isDestroyed()) {
      return null
    }
    const bounds = win.getBounds()
    const contentBounds = win.getContentBounds()
    const workArea = screen.getDisplayMatching(bounds).workArea
    const expected = Math.min(
      Math.floor(workArea.width),
      Math.max(340, Math.min(520, Math.round(workArea.width * 0.24)))
    )
    return {
      boundsWidth: bounds.width,
      contentWidth: contentBounds.width,
      expected
    }
  }, auxBrowserWindowId)
  expect(initialBoundsMetrics).not.toBeNull()
  // Allow Win32 DWM hidden-titlebar frame/DPI tolerance while asserting display-scaled compact width.
  expect(
    Math.abs(initialBoundsMetrics!.contentWidth - initialBoundsMetrics!.expected)
  ).toBeLessThanOrEqual(16)
  expect(initialBoundsMetrics!.boundsWidth).toBeLessThan(840)

  await expect
    .poll(
      async () =>
        auxPage.evaluate(() => {
          const sidebar = document.querySelector<HTMLElement>('[data-right-sidebar-open]')
          if (!sidebar) {
            return null
          }
          const rect = sidebar.getBoundingClientRect()
          return rect.left <= 2 && Math.abs(rect.right - window.innerWidth) <= 2
        }),
      { timeout: 10_000, message: 'Compact detached sidebar did not fill viewport without gap' }
    )
    .toBe(true)

  const primaryShotPath = screenshotOutputPath(testInfo, 'spec-a-primary-detached.png')
  const auxShotPath = screenshotOutputPath(testInfo, 'spec-a-auxiliary-sidebar.png')
  const [primaryShot, auxShot] = await Promise.all([
    primaryPage.screenshot({ path: primaryShotPath }),
    auxPage.screenshot({ path: auxShotPath })
  ])
  expect(primaryShot.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true)
  expect(auxShot.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))).toBe(true)
  expect(auxShot.byteLength).toBeGreaterThan(2_048)

  // Start from a manually widened 600px solo auxiliary window; sidebar must remain right-aligned.
  // Allow +/-2 DIP tolerance for Win32 fractional display scaling round-trips on setBounds.
  await auxWindowHandle.evaluate((bw) => {
    const current = bw.getBounds()
    bw.setBounds({ ...current, width: 600 })
  })
  await expect
    .poll(async () =>
      Math.abs((await auxWindowHandle.evaluate((bw) => bw.getBounds().width)) - 600)
    )
    .toBeLessThanOrEqual(2)
  await expect
    .poll(
      async () =>
        auxPage.evaluate(() => {
          const sidebar = document.querySelector<HTMLElement>('[data-right-sidebar-open]')
          if (!sidebar) {
            return false
          }
          const rect = sidebar.getBoundingClientRect()
          return rect.left > 10 && Math.abs(rect.right - window.innerWidth) <= 2
        }),
      { timeout: 10_000, message: 'Manually widened solo sidebar did not stay right-aligned' }
    )
    .toBe(true)

  const auxExplorer = auxPage.locator('[data-orca-explorer-shell]')
  const readmeRow = auxExplorer.locator('[data-file-explorer-row]').filter({
    has: auxPage.getByText('README.md', { exact: true })
  })
  await expect(readmeRow).toBeVisible({ timeout: 15_000 })
  await readmeRow.click()
  await expect(auxPage.getByTestId('auxiliary-editor-deck')).toBeVisible({ timeout: 20_000 })

  await expect
    .poll(
      async () => {
        const metrics = await electronApp.evaluate(({ BrowserWindow, screen }, winId) => {
          const win = BrowserWindow.fromId(winId)
          if (!win || win.isDestroyed()) {
            return null
          }
          const bounds = win.getBounds()
          const workArea = screen.getDisplayMatching(bounds).workArea
          return { width: bounds.width, expected: Math.min(1240, workArea.width) }
        }, auxBrowserWindowId)
        return metrics ? Math.abs(metrics.width - metrics.expected) <= 2 : false
      },
      { timeout: 15_000, message: 'Auxiliary window did not expand to min(1240, workArea.width)' }
    )
    .toBe(true)

  // Closing the sole open file must preserve the bound workspace and keep the sidebar right-aligned.
  await auxPage
    .locator('[data-testid="auxiliary-editor-deck"]')
    .getByRole('button', { name: /^Close / })
    .first()
    .click()
  await expect(auxPage.getByTestId('auxiliary-editor-deck')).toHaveCount(0, { timeout: 10_000 })
  await expect(auxExplorer).toBeVisible({ timeout: 10_000 })
  await expect(readmeRow).toBeVisible({ timeout: 10_000 })
  await expect(auxPage.locator('[data-slot="auxiliary-titlebar-strip"]')).toContainText(
    ws1.branchName
  )
  await expect
    .poll(
      async () =>
        auxPage.evaluate(() => {
          const sidebar = document.querySelector<HTMLElement>('[data-right-sidebar-open]')
          if (!sidebar) {
            return false
          }
          const rect = sidebar.getBoundingClientRect()
          return rect.left > 100 && Math.abs(rect.right - window.innerWidth) <= 2
        }),
      {
        timeout: 10_000,
        message: 'Sidebar did not stay right-aligned after closing last editor tab'
      }
    )
    .toBe(true)
  await auxPage.screenshot({
    path: screenshotOutputPath(testInfo, 'spec-a-auxiliary-after-close-file.png')
  })

  await auxPage.getByRole('button', { name: /Source Control/ }).click()
  const ws1DiffEntry = auxPage
    .locator('[data-testid="source-control-entry"]')
    .filter({ hasText: path.basename(GOLDEN_CHANGED_PATH) })
  await expect(ws1DiffEntry).toBeVisible({ timeout: 15_000 })
  await ws1DiffEntry.click()
  await expect(auxPage.locator('.monaco-diff-editor')).toBeVisible({ timeout: 20_000 })
  await expect(
    auxPage
      .locator('.modified-in-monaco-diff-editor .view-line')
      .filter({ hasText: GOLDEN_ADDED_LINE })
  ).toBeVisible()

  // Default Follow mode -> switch workspace in primary -> auxiliary follows in real time (closing H4).
  const bindingPill = auxPage.getByTestId('auxiliary-workspace-binding-pill')
  const auxTitlebar = auxPage.locator('[data-slot="auxiliary-titlebar-strip"]')
  await expect(bindingPill).toHaveAttribute('data-binding-mode', 'follow')
  await expect(auxTitlebar).toContainText(ws1.branchName)

  const ws2PrimaryOption = primaryPage
    .locator('[role="option"]')
    .filter({ hasText: ws2.branchName })
  await expect(ws2PrimaryOption).toBeVisible({ timeout: 15_000 })
  await ws2PrimaryOption.click()
  await expect(ws2PrimaryOption).toHaveAttribute('aria-current', 'page', { timeout: 15_000 })
  await expect(auxTitlebar).toContainText(ws2.branchName, { timeout: 15_000 })

  const ws2DiffEntry = auxPage
    .locator('[data-testid="source-control-entry"]')
    .filter({ hasText: path.basename(GOLDEN_CHANGED_PATH) })
  await expect(ws2DiffEntry).toBeVisible({ timeout: 15_000 })
  await ws2DiffEntry.click()
  await expect(
    auxPage
      .locator('.modified-in-monaco-diff-editor .view-line')
      .filter({ hasText: WS2_ADDED_LINE })
  ).toBeVisible({ timeout: 20_000 })
  const ws2ExpectedDiffTitle = `${realpathSync(ws2IndexPath).replaceAll('\\', '/')} (diff)`
  await expect(auxPage.locator('.editor-header-path').first()).toHaveAttribute(
    'title',
    ws2ExpectedDiffTitle
  )

  // Toggle Pin mode in auxiliary titlebar -> switch primary back to ws1 -> auxiliary stays on ws2.
  await bindingPill.click()
  await expect(bindingPill).toHaveAttribute('data-binding-mode', 'pin')
  await expect(bindingPill).toHaveAttribute('aria-pressed', 'true')

  const ws1PrimaryOption = primaryPage
    .locator('[role="option"]')
    .filter({ hasText: ws1.branchName })
  await ws1PrimaryOption.click()
  await expect(ws1PrimaryOption).toHaveAttribute('aria-current', 'page', { timeout: 15_000 })

  await expect(auxTitlebar).toContainText(ws2.branchName)
  await expect(
    auxPage
      .locator('.modified-in-monaco-diff-editor .view-line')
      .filter({ hasText: WS2_ADDED_LINE })
  ).toBeVisible()
  await expect(auxPage.locator('.editor-header-path').first()).toHaveAttribute(
    'title',
    ws2ExpectedDiffTitle
  )

  // Trigger global search from primary window -> search input opens/focuses in auxiliary window while primary stays unmounted (closing H5).
  await primaryPage.locator('body').press('ControlOrMeta+Shift+F')
  const auxSearchInput = auxPage.getByRole('combobox', { name: 'Search files' })
  await expect(auxSearchInput).toBeVisible({ timeout: 15_000 })
  await expect(auxSearchInput).toBeFocused()
  await expect(primaryPage.locator('[data-right-sidebar-open]')).toHaveCount(0)
  await expect(primaryPage.locator('[data-file-search-input="true"]')).toHaveCount(0)

  // Mount seeded plugin panel in auxiliary window -> <webview> attaches cleanly; rogue browser-partition <webview> is rejected (closing M4).
  await openPluginPanelInAuxiliarySidebar(auxPage, seededTestPlugin!.panelTitle)
  const pluginWebview = auxPage.locator(`webview[title="${seededTestPlugin!.panelTitle}"]`)
  await expect(pluginWebview).toBeVisible({ timeout: 20_000 })

  const auxWebContentsId = await auxWindowHandle.evaluate((bw) => bw.webContents.id)
  await expect
    .poll(
      () =>
        electronApp.evaluate(({ webContents }, hostWcId) => {
          const guests = webContents
            .getAllWebContents()
            .filter(
              (wc) =>
                !wc.isDestroyed() &&
                wc.getType() === 'webview' &&
                wc.hostWebContents?.id === hostWcId
            )
          return guests.some((wc) => wc.getURL().startsWith('orca-plugin-frame:'))
        }, auxWebContentsId),
      { timeout: 20_000, message: 'Plugin <webview> guest did not attach to auxiliary window' }
    )
    .toBe(true)

  const blockedAttachPromise = electronApp.evaluate(({ BrowserWindow }, winId) => {
    return new Promise<{
      defaultPrevented: boolean
      partition: string | null
    }>((resolve, reject) => {
      const win = BrowserWindow.fromId(winId)
      if (!win || win.isDestroyed()) {
        reject(new Error('Auxiliary BrowserWindow destroyed before rogue webview test'))
        return
      }
      win.webContents.once('will-attach-webview', (event, _webPreferences, params) => {
        resolve({
          defaultPrevented: event.defaultPrevented,
          partition: typeof params.partition === 'string' ? params.partition : null
        })
      })
    })
  }, auxBrowserWindowId)

  await auxPage.evaluate(() => {
    const rogue = document.createElement('webview')
    rogue.setAttribute('data-testid', 'rogue-browser-partition-webview')
    rogue.setAttribute('partition', 'persist:orca-browser-default')
    rogue.setAttribute('src', 'data:text/html,<h1>RogueBrowserGuest</h1>')
    document.body.appendChild(rogue)
  })
  await expect(auxPage.getByTestId('rogue-browser-partition-webview')).toBeAttached()
  const blockedAttach = await blockedAttachPromise
  expect(blockedAttach).toEqual({
    defaultPrevented: true,
    partition: 'persist:orca-browser-default'
  })

  const guestUrls = await electronApp.evaluate(({ webContents }, hostWcId) => {
    return webContents
      .getAllWebContents()
      .filter(
        (wc) =>
          !wc.isDestroyed() && wc.getType() === 'webview' && wc.hostWebContents?.id === hostWcId
      )
      .map((wc) => wc.getURL())
  }, auxWebContentsId)
  expect(guestUrls.length).toBe(1)
  expect(guestUrls[0]?.startsWith('orca-plugin-frame:')).toBe(true)
  expect(guestUrls.some((url) => url.includes('RogueBrowserGuest'))).toBe(false)

  await auxPage.screenshot({
    path: screenshotOutputPath(testInfo, 'spec-a-auxiliary-expanded-plugin.png')
  })

  // Verify OrcaRuntimeService's authoritative attached window ID matches main's primary BrowserWindow.id and not auxiliary's.
  const primaryWindowHandle = await electronApp.browserWindow(primaryPage)
  const primaryBrowserWindowId = await primaryWindowHandle.evaluate((bw) => bw.id)
  const runtimeStatus = await primaryPage.evaluate(() => window.api.runtime.getStatus())
  const mainWindows = await electronApp.evaluate(({ BrowserWindow }) => {
    return BrowserWindow.getAllWindows()
      .filter((win) => !win.isDestroyed())
      .map((win) => ({
        id: win.id,
        isAuxiliary: win.webContents.getURL().includes('auxiliary.html')
      }))
  })
  const mainPrimaryWin = mainWindows.find((win) => !win.isAuxiliary)
  const mainAuxWin = mainWindows.find((win) => win.isAuxiliary)
  expect(mainPrimaryWin?.id).toBe(primaryBrowserWindowId)
  expect(mainAuxWin?.id).toBe(auxBrowserWindowId)
  expect(runtimeStatus.authoritativeWindowId).toBe(mainPrimaryWin?.id)
  expect(runtimeStatus.authoritativeWindowId).not.toBe(auxBrowserWindowId)
})
