import type { ReactNode } from 'react'
import { ActivityIndicator, ScrollView, Text, View } from 'react-native'
import { SquareTerminal } from 'lucide-react-native'
import type { RemoteServerUpdateRestartImpact } from '../../../../../src/shared/remote-runtime/host-catalog/remote-server-update'
import { MobileAgentIcon } from '../../../components/icons/MobileAgentIcon'
import {
  LIST_LEADING_INSET,
  ListGroup,
  ListRow,
  SectionHeader
} from '../../../components/list/ListGroup'
import { mobileTuiAgentLabel } from '../../../agents/mobile-tui-agents'
import { useMobileTranslation } from '../../../i18n/use-mobile-translation'
import type { Translate } from '../../../i18n/mobile-i18n'
import { spacing, type, type MobilePalette } from '../../../theme/mobile-theme'
import { themedStyleSheet, useThemedStyles } from '../../../theme/themed-styles'
import { useMobileColors } from '../../../theme/use-mobile-color-scheme'
import {
  unconfirmableActiveChatCount,
  type HostOrcaRestartImpact
} from './host-orca-restart-impact'

// Bounded scroll window keeps the primary action visible while rendering every confirmable chat row.
const IMPACT_LIST_MAX_HEIGHT = 240

export type RestartImpactRow = {
  key: string
  title: string
  subtitle?: string
  value?: string
  valueColor?: string
  strong?: boolean
  leading: ReactNode
  testID?: string
}

export function buildRestartImpactRows(
  impact: RemoteServerUpdateRestartImpact,
  addedChatIds: ReadonlySet<string>,
  t: Translate,
  colors: Pick<MobilePalette, 'textPrimary' | 'statusAmberText'>
): RestartImpactRow[] {
  const titleCounts = new Map<string, number>()
  for (const chat of impact.chats) {
    const normalized = chat.title?.trim()
    if (normalized) {
      titleCounts.set(normalized, (titleCounts.get(normalized) ?? 0) + 1)
    }
  }
  const chatRows = impact.chats.map((chat) => {
    const title = chat.title?.trim() || null
    const agent = chat.agent ? mobileTuiAgentLabel(chat.agent) : null
    const duplicateTitle = title !== null && (titleCounts.get(title) ?? 0) > 1
    const subtitle =
      title === null
        ? chat.sessionId
        : duplicateTitle
          ? agent
            ? `${agent} · ${chat.sessionId}`
            : chat.sessionId
          : (agent ?? undefined)
    const isNew = addedChatIds.has(chat.sessionId)
    return {
      isNew,
      row: {
        key: chat.sessionId,
        title: title ?? agent ?? t('host.updates.chat', 'Chat'),
        ...(subtitle ? { subtitle } : {}),
        ...(isNew
          ? {
              value: t('host.updates.newlyActive', 'New'),
              valueColor: colors.statusAmberText,
              strong: true
            }
          : {}),
        leading: chat.agent ? <MobileAgentIcon agentId={chat.agent} size={20} /> : <View />,
        testID: `restart-impact-chat-${chat.sessionId}`
      } satisfies RestartImpactRow
    }
  })
  // Surface newly active chats first so a swapped or expanded risk set is immediately visible.
  const orderedChats: RestartImpactRow[] = [
    ...chatRows.filter((item) => item.isNew).map((item) => item.row),
    ...chatRows.filter((item) => !item.isNew).map((item) => item.row)
  ]
  // Not restored afterwards, so each is named by its saved host, like the chats above it.
  const sshTerminals: RestartImpactRow[] = (impact.plainSshTerminals ?? []).map((terminal) => ({
    key: `ssh:${terminal.targetId}`,
    title: terminal.label ?? t('host.updates.sshTerminal', 'SSH terminal'),
    ...(terminal.label ? { subtitle: t('host.updates.sshTerminal', 'SSH terminal') } : {}),
    leading: <SquareTerminal size={18} color={colors.textPrimary} />
  }))
  const terminals = impact.terminalPtyIds.length
  return terminals === 0
    ? [...orderedChats, ...sshTerminals]
    : [
        ...orderedChats,
        ...sshTerminals,
        {
          key: 'terminals',
          title:
            terminals === 1
              ? t('host.updates.terminals_one', '{{count}} terminal', { count: terminals })
              : t('host.updates.terminals_other', '{{count}} terminals', { count: terminals }),
          leading: <SquareTerminal size={18} color={colors.textPrimary} />
        }
      ]
}

export function HostOrcaRestartImpactList(props: { impact: HostOrcaRestartImpact | null }) {
  const t = useMobileTranslation()
  const colors = useMobileColors()
  const styles = useThemedStyles(stylesSheet)
  if (!props.impact || props.impact.state === 'loading') {
    return (
      <View style={styles.impactLoading}>
        <ActivityIndicator size="small" color={colors.textSecondary} />
      </View>
    )
  }
  if (props.impact.state === 'unknown') {
    return (
      <>
        {props.impact.unconfirmableRefusal ? (
          <Text style={styles.note}>
            {t(
              'host.updates.impactUnconfirmableRefusal',
              'Other active sessions (such as Quick Chat or starting chats) blocked this restart. Stop or close them first, then check again.'
            )}
          </Text>
        ) : props.impact.confirmationNotAccepted ? (
          <Text style={styles.note}>
            {t(
              'host.updates.impactConfirmationNotAccepted',
              'Restart confirmation wasn’t accepted by the host. An older paired desktop relay may not forward chat confirmations—update the paired desktop, connect directly, or stop the active chats, then check again.'
            )}
          </Text>
        ) : null}
        <Text style={styles.note}>
          {t(
            'host.updates.impactUnknown',
            'Couldn’t check what’s running there. Agents and terminals Orca runs itself will stop.'
          )}
        </Text>
      </>
    )
  }
  const unconfirmable = unconfirmableActiveChatCount(props.impact.impact)
  const addedChatIds = props.impact.addedChatIds ?? []
  const addedSet = new Set(addedChatIds)
  const addedChatCount = props.impact.impact.chats.filter((chat) =>
    addedSet.has(chat.sessionId)
  ).length
  const addedChatKey = addedChatIds.join('\u0000')
  const rows = buildRestartImpactRows(props.impact.impact, addedSet, t, colors)
  const hasUnconfirmableNote = unconfirmable > 0 || props.impact.unconfirmableRefusal === true
  const hasConfirmationNote = props.impact.confirmationNotAccepted === true
  if (rows.length === 0 && !hasUnconfirmableNote && !hasConfirmationNote) {
    return null
  }
  return (
    <>
      {addedChatCount > 0 ? (
        <Text style={[styles.note, styles.highlightNote]} testID="host-orca-new-chats-notice">
          {addedChatCount === 1
            ? t(
                'host.updates.impactNewChats_one',
                '{{count}} new active chat started since you last checked. Review the updated list before restarting.',
                { count: addedChatCount }
              )
            : t(
                'host.updates.impactNewChats_other',
                '{{count}} new active chats started since you last checked. Review the updated list before restarting.',
                { count: addedChatCount }
              )}
        </Text>
      ) : null}
      {rows.length > 0 ? (
        <>
          <SectionHeader
            title={t('host.updates.willRestart', 'Will restart')}
            count={rows.length}
          />
          <ScrollView
            key={addedChatKey}
            style={styles.impactScroll}
            nestedScrollEnabled
            showsVerticalScrollIndicator
            testID="host-orca-restart-impact-list"
          >
            <ListGroup separatorInset={LIST_LEADING_INSET}>
              {rows.map((row) => (
                <ListRow
                  key={row.key}
                  title={row.title}
                  subtitle={row.subtitle}
                  value={row.value}
                  valueColor={row.valueColor}
                  strong={row.strong}
                  leading={row.leading}
                  testID={row.testID}
                />
              ))}
            </ListGroup>
          </ScrollView>
        </>
      ) : null}
      {unconfirmable > 0 ? (
        <Text style={styles.note} testID="host-orca-unconfirmable-notice">
          {unconfirmable === 1
            ? t(
                'host.updates.impactUnconfirmable_one',
                '{{count}} other active session (such as Quick Chat or a starting chat) would stop on restart. Stop or close it first, then check again.',
                { count: unconfirmable }
              )
            : t(
                'host.updates.impactUnconfirmable_other',
                '{{count}} other active sessions (such as Quick Chat or starting chats) would stop on restart. Stop or close them first, then check again.',
                { count: unconfirmable }
              )}
        </Text>
      ) : props.impact.unconfirmableRefusal ? (
        <Text style={styles.note} testID="host-orca-unconfirmable-notice">
          {t(
            'host.updates.impactUnconfirmableRefusal',
            'Other active sessions (such as Quick Chat or starting chats) blocked this restart. Stop or close them first, then check again.'
          )}
        </Text>
      ) : null}
      {hasConfirmationNote ? (
        <Text style={styles.note} testID="host-orca-confirmation-rejected-notice">
          {t(
            'host.updates.impactConfirmationNotAccepted',
            'Restart confirmation wasn’t accepted by the host. An older paired desktop relay may not forward chat confirmations—update the paired desktop, connect directly, or stop the active chats, then check again.'
          )}
        </Text>
      ) : null}
    </>
  )
}

const stylesSheet = themedStyleSheet((colors) => ({
  impactLoading: { paddingVertical: spacing.lg, alignItems: 'center' },
  impactScroll: { maxHeight: IMPACT_LIST_MAX_HEIGHT },
  note: {
    marginTop: spacing.md,
    paddingHorizontal: spacing.lg,
    ...type.footnote,
    color: colors.textSecondary
  },
  highlightNote: {
    color: colors.statusAmberText
  }
}))
