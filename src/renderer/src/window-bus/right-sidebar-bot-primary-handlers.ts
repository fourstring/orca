import { folderWorkspaceKey } from '../../../shared/workspace/identity/workspace-scope'
import { parsePaneKey } from '../../../shared/workspace-layout/stable-pane-id'
import { openBotAutomation, openBotAutomations } from '@/components/bots/bot-automation-open'
import {
  openBotChatTab,
  openBotSession,
  openWorkspaceChatRow
} from '@/components/bots/bot-session-open'
import { activateAiVaultStructuredSession } from '@/lib/agent-session/open/activate-ai-vault-structured-session'
import { readHostBots } from '@/lib/bot-catalog-snapshot'
import { openOrchestrationWorker, revealWorkerPane } from '@/lib/open-orchestration-worker'
import { revealTerminalPane } from '@/lib/workspace/activation/reveal-terminal-pane'
import { useAppStore } from '@/store/index'
import * as parsers from './right-sidebar-delegation-payload-parsers'
import type {
  PrimaryDelegationActionResult,
  RevealBotChatInPrimaryResult
} from './right-sidebar-delegation-types'

export async function executePrimaryRevealBotChat(
  raw: unknown
): Promise<RevealBotChatInPrimaryResult> {
  const req = parsers.parseRevealBotChatRequest(raw)
  if (!req) {
    return { ok: false, opened: false, message: parsers.invalidDelegationPayloadMessage() }
  }
  if (req.kind === 'tab') {
    const opened = await openBotChatTab(req.bot, req.sessionId)
    return opened
      ? { ok: true, opened: true }
      : { ok: false, opened: false, message: parsers.failedPrimaryDelegationActionMessage() }
  }
  const homeKnown =
    req.bot.hostId !== 'local' ||
    readHostBots(req.bot.hostId).some((bot) => bot.id === req.bot.id) ||
    parsers.isKnownPrimaryWorkspace(
      useAppStore.getState(),
      folderWorkspaceKey(req.bot.folderWorkspaceId)
    )
  if (!homeKnown) {
    return { ok: false, opened: false, message: parsers.unavailablePrimaryWorkspaceMessage() }
  }
  if (req.kind === 'session') {
    openBotSession(req.bot, req.sessionId)
    return { ok: true, opened: true }
  }
  openWorkspaceChatRow(req.bot, req.chat)
  return { ok: true }
}

export async function executePrimaryRevealOrchestrationWorker(
  raw: unknown
): Promise<PrimaryDelegationActionResult> {
  const req = parsers.parseRevealOrchestrationWorkerRequest(raw)
  if (!req) {
    return { ok: false, message: parsers.invalidDelegationPayloadMessage() }
  }
  if (req.kind === 'pane') {
    if (!parsers.isKnownPrimaryWorkspace(useAppStore.getState(), req.workspaceId, req.hostId)) {
      return { ok: false, message: parsers.unavailablePrimaryWorkspaceMessage() }
    }
    if (req.paneKey) {
      const parsed = parsePaneKey(req.paneKey)
      if (!parsed) {
        return { ok: false, message: parsers.invalidDelegationPayloadMessage() }
      }
      return revealTerminalPane({
        worktreeId: req.workspaceId,
        tabId: parsed.tabId,
        leafId: parsed.leafId,
        executionHostId: req.hostId ?? null
      })
        ? { ok: true }
        : { ok: false, message: parsers.unavailablePrimaryWorkspaceMessage() }
    }
    revealWorkerPane(req.workspaceId, null, req.hostId)
    return useAppStore.getState().activeWorktreeId === req.workspaceId
      ? { ok: true }
      : { ok: false, message: parsers.unavailablePrimaryWorkspaceMessage() }
  }
  if (req.worker.chatSessionId && req.worker.worktreeId) {
    const opened = await activateAiVaultStructuredSession(
      {
        structuredSession: {
          workspaceId: req.worker.worktreeId,
          sessionId: req.worker.chatSessionId
        }
      },
      undefined,
      req.target
    )
    return opened
      ? { ok: true }
      : { ok: false, message: parsers.failedPrimaryDelegationActionMessage() }
  }
  openOrchestrationWorker(req.worker, req.target)
  return { ok: true }
}

export function executePrimaryOpenBotAutomation(raw: unknown): PrimaryDelegationActionResult {
  const req = parsers.parseOpenBotAutomationRequest(raw)
  if (!req) {
    return { ok: false, message: parsers.invalidDelegationPayloadMessage() }
  }
  if (req.kind === 'run') {
    openBotAutomation(req.hostId, req.automationId, req.runId)
    const state = useAppStore.getState()
    return state.activeView === 'automations' &&
      state.pendingAutomationRunNavigation?.automationId === req.automationId
      ? { ok: true }
      : { ok: false, message: parsers.failedPrimaryDelegationActionMessage() }
  }
  openBotAutomations(req.bot)
  return useAppStore.getState().activeView === 'automations'
    ? { ok: true }
    : { ok: false, message: parsers.failedPrimaryDelegationActionMessage() }
}
