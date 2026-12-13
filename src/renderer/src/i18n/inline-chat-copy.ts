import { translate } from '@/i18n/i18n'
import type { Translate } from '@/i18n/use-translate'

export type InlineChatCopy = {
  openAction: string
  openTooltip: string
  shortcutTitle: string
  shortcutDescription: string
  newThread: string
  clearDisabled: string
  commandDisabled: string
  sending: string
  attachmentNotSent: string
  selectionRequired: string
  resumeDraft: string
  sendFailed: string
  attachmentFailed: string
  agentUnavailable: string
  historyUnavailable: string
  modelDefault: string
  renameThread: string
  renamePlaceholder: string
  deleteThread: string
  deleteAnchor: string
  deleteRefused: string
  threadCount: (count: number) => string
  noThreads: string
  fromCommit: (sha: string) => string
  close: string
  minimize: string
  unanchoredBanner: string
  foreignWorktreeBanner: string
  branchInWorkspaceAction: string
  noApprovalSupportBadge: string
  noApprovalSupportWarning: string
  renameLookupTimedOut: string
  renameLimitExceeded: string
  largeDiffDisabled: string
  drawerTitle: string
  anchoredGroup: string
  unanchoredGroup: string
  originalDeletedGroup: string
  includeOtherBranchesToggle: string
  reanchorAction: string
  reanchorNoSelectionHint: string
  drawerOpenAction: string
  switchToSideBySideHint: string
  originalPathLabel: (path: string) => string
  reason: {
    modifiedInCommit: string
    deletedInCommit: string
    modifiedInWorkingTree: string
    commitMissing: string
    uncommittedModified: string
    folderContentChanged: string
  }
  state: {
    idle: string
    working: string
    waitingApproval: string
  }
}

export function getInlineChatCopy(t: Translate = translate): InlineChatCopy {
  return {
    openAction: t('inlineChat.openAction', 'Inline chat'),
    openTooltip: t('inlineChat.openTooltip', 'Ask an agent about this selection'),
    shortcutTitle: t('inlineChat.shortcutTitle', 'Open inline chat'),
    shortcutDescription: t(
      'inlineChat.shortcutDescription',
      'Open an inline chat anchored to the current editor selection'
    ),
    newThread: t('inlineChat.newThread', 'New thread'),
    commandDisabled: t(
      'inlineChat.commandDisabled',
      'This chat command is unavailable in inline chat. Use the controls below for model and permission changes.'
    ),
    sending: t('inlineChat.sending', 'Sending…'),
    selectionRequired: t(
      'inlineChat.selectionRequired',
      'Select text in this editor and open Inline chat again to send this draft.'
    ),
    resumeDraft: t(
      'inlineChat.resumeDraft',
      'A draft needs attention. Choose New thread to review and retry it.'
    ),
    attachmentNotSent: t(
      'inlineChat.attachmentNotSent',
      'The chat was created but the message and attachments were not sent. Send again to retry.'
    ),
    clearDisabled: t(
      'inlineChat.clearDisabled',
      'Use New thread instead of /clear in inline chat.'
    ),
    sendFailed: t('inlineChat.sendFailed', 'Could not send the message. Try again.'),
    attachmentFailed: t('inlineChat.attachmentFailed', 'Could not attach files to this chat.'),
    agentUnavailable: t('inlineChat.agentUnavailable', 'This agent is unavailable on this host.'),
    historyUnavailable: t('inlineChat.historyUnavailable', 'Could not load this conversation.'),
    modelDefault: t('inlineChat.modelDefault', 'Default model'),
    renameThread: t('inlineChat.renameThread', 'Rename thread'),
    renamePlaceholder: t('inlineChat.renamePlaceholder', 'Thread title'),
    deleteThread: t('inlineChat.deleteThread', 'Delete thread'),
    deleteAnchor: t('inlineChat.deleteAnchor', 'Delete anchor'),
    deleteRefused: t(
      'inlineChat.deleteRefused',
      'Wait for the active turn to finish before deleting.'
    ),
    threadCount: (count: number) =>
      t('inlineChat.threadCount', '{{count}} threads', {
        count,
        defaultValue_one: '{{count}} thread'
      }),
    noThreads: t('inlineChat.noThreads', 'No inline chats yet'),
    fromCommit: (sha: string) => t('inlineChat.fromCommit', 'From {{sha}}', { sha }),
    close: t('inlineChat.close', 'Close'),
    minimize: t('inlineChat.minimize', 'Minimize'),
    unanchoredBanner: t(
      'inlineChat.unanchoredBanner',
      'This anchor could not be matched to the current file.'
    ),
    foreignWorktreeBanner: t(
      'inlineChat.foreignWorktreeBanner',
      'Started in another workspace. Replies are read-only context from the original conversation.'
    ),
    branchInWorkspaceAction: t('inlineChat.branchInWorkspaceAction', 'Branch in this workspace'),
    noApprovalSupportBadge: t('inlineChat.noApprovalSupportBadge', 'No tool approvals'),
    noApprovalSupportWarning: t(
      'inlineChat.noApprovalSupportWarning',
      'This agent runs without interactive tool approvals in inline chat.'
    ),
    renameLookupTimedOut: t(
      'inlineChat.renameLookupTimedOut',
      'Rename lookup timed out. Some older file moves may not be shown.'
    ),
    renameLimitExceeded: t(
      'inlineChat.renameLimitExceeded',
      'Too many changed files to trace all renames.'
    ),
    largeDiffDisabled: t(
      'inlineChat.largeDiffDisabled',
      'Inline chat is unavailable on truncated large diffs.'
    ),
    drawerTitle: t('inlineChat.drawerTitle', 'Inline chats'),
    anchoredGroup: t('inlineChat.anchoredGroup', 'Anchored'),
    unanchoredGroup: t('inlineChat.unanchoredGroup', 'Unanchored'),
    originalDeletedGroup: t('inlineChat.originalDeletedGroup', 'Original / Deleted lines'),
    includeOtherBranchesToggle: t(
      'inlineChat.includeOtherBranchesToggle',
      'Include other branches'
    ),
    reanchorAction: t('inlineChat.reanchorAction', 'Re-anchor to selection'),
    reanchorNoSelectionHint: t(
      'inlineChat.reanchorNoSelectionHint',
      'Select lines in the editor to re-anchor this chat.'
    ),
    drawerOpenAction: t('inlineChat.drawerOpenAction', 'Open'),
    switchToSideBySideHint: t(
      'inlineChat.switchToSideBySideHint',
      'Switch to side-by-side diff to view inline highlight'
    ),
    originalPathLabel: (path: string) =>
      t('inlineChat.originalPathLabel', 'Originally {{path}}', { path }),
    reason: {
      modifiedInCommit: t('inlineChat.reason.modifiedInCommit', 'Modified in a later commit'),
      deletedInCommit: t('inlineChat.reason.deletedInCommit', 'Deleted in a later commit'),
      modifiedInWorkingTree: t(
        'inlineChat.reason.modifiedInWorkingTree',
        'Modified in working tree'
      ),
      commitMissing: t(
        'inlineChat.reason.commitMissing',
        'Original commit is not available in this repository'
      ),
      uncommittedModified: t(
        'inlineChat.reason.uncommittedModified',
        'Uncommitted lines changed since anchor was created'
      ),
      folderContentChanged: t(
        'inlineChat.reason.folderContentChanged',
        'Anchored lines changed in folder'
      )
    },
    state: {
      idle: t('inlineChat.state.idle', 'Idle'),
      working: t('inlineChat.state.working', 'Working'),
      waitingApproval: t('inlineChat.state.waitingApproval', 'Waiting for approval')
    }
  }
}
