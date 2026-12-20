import { createElement, type ReactNode } from 'react'
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { HostOrcaRestartImpact, HostOrcaUpdate } from './host-orca-update'
import { HostOrcaUpdateSheet } from './HostOrcaUpdateSheet'

vi.mock('react-native', () => ({
  ActivityIndicator: 'ActivityIndicator',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Text: 'Text',
  View: 'View',
  Platform: { OS: 'ios', select: (o: Record<string, unknown>) => o.ios },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  useColorScheme: () => 'dark',
  AppState: { addEventListener: () => ({ remove() {} }) },
  Appearance: { getColorScheme: () => 'dark', addChangeListener: () => ({ remove() {} }) }
}))

vi.mock(
  'lucide-react-native',
  () => new Proxy({}, { get: (_, name) => String(name), has: () => true })
)

vi.mock('react-native-reanimated', () => ({
  default: { View: 'AnimatedView', ScrollView: 'AnimatedScrollView' },
  Easing: { bezier: () => (t: number) => t },
  ReduceMotion: { Never: 'never' },
  runOnJS: (fn: (...args: unknown[]) => unknown) => fn,
  useAnimatedStyle: () => ({}),
  useSharedValue: (value: unknown) => ({ value }),
  withTiming: (value: unknown) => value
}))

vi.mock('../../../components/bottom-drawer/BottomDrawer', () => ({
  BottomDrawer: ({ visible, children }: { visible: boolean; children: ReactNode }) =>
    visible ? createElement('BottomDrawer', null, children) : null
}))

vi.mock('../../../components/icons/MobileAgentIcon', () => ({
  MobileAgentIcon: (props: { agentId: string }) => createElement('MobileAgentIcon', props)
}))

let tree: ReactTestRenderer | null = null

afterEach(() => {
  const shown = tree
  if (shown) {
    act(() => shown.unmount())
  }
  tree = null
})

const isHost = (node: { type: unknown }, name: string): boolean => node.type === name

function textContent(node: ReactTestInstance): string {
  return node.children
    .map((child) => (typeof child === 'string' ? child : textContent(child)))
    .join('')
}

function allTexts(root: ReactTestInstance): string[] {
  return root
    .findAll((node) => isHost(node, 'Text'))
    .map((node) => textContent(node))
    .filter((value) => value.length > 0)
}

function downloadedUpdate(impact: HostOrcaRestartImpact): HostOrcaUpdate {
  return {
    snapshot: {
      appVersion: '1.0.0',
      runtimeId: 'r1',
      support: { installMode: 'supervised-headless-serve', automatic: true, reason: 'available' },
      status: { state: 'downloaded', version: '2.0.0' }
    },
    entry: {
      environmentId: 'srv-1',
      name: 'H4 Server',
      phase: 'downloaded',
      currentVersion: '1.0.0',
      targetVersion: '2.0.0',
      progress: null,
      runtimeId: 'r1',
      liveTabCount: 0,
      liveLeafCount: 0,
      support: { installMode: 'supervised-headless-serve', automatic: true, reason: 'available' },
      error: null
    },
    impact,
    busy: false
  }
}

function renderSheet(update: HostOrcaUpdate): ReactTestInstance {
  const previous = tree
  if (previous) {
    act(() => previous.unmount())
    tree = null
  }
  act(() => {
    tree = create(
      createElement(HostOrcaUpdateSheet, {
        visible: true,
        hostName: 'H4 Server',
        update,
        online: true,
        onClose: () => {},
        onDownload: () => {},
        onRecheck: () => {},
        onRestart: () => {}
      })
    )
  })
  return tree!.root
}

describe('HostOrcaUpdateSheet restart confirmation rendering (R34, R43, R44)', () => {
  it('renders stop-first prompt with Check again (not Download or Restart Orca) when unconfirmable sessions block restart (R34)', () => {
    const root = renderSheet(
      downloadedUpdate({
        state: 'ready',
        impact: {
          chats: [
            { sessionId: 'visible', agent: 'claude', worktreeId: null, title: 'Visible chat' }
          ],
          unconfirmableActiveChatCount: 1,
          terminalPtyIds: [],
          plainSshTerminals: []
        }
      })
    )
    const texts = allTexts(root)
    expect(texts).toContain('Visible chat')
    expect(texts).toContain('Check again')
    expect(texts).not.toContain('Download')
    expect(texts).not.toContain('Restart Orca')
    expect(texts.some((line) => line.includes('1 other active session (such as Quick Chat'))).toBe(
      true
    )
  })

  it('renders all 5+ confirmable chats inside a scrollable list without hiding behind "N more" and calls out swapped chat 6 distinctly (R43)', () => {
    const makeChats = (ids: string[]) =>
      ids.map((id) => ({
        sessionId: id,
        agent: 'claude',
        worktreeId: null,
        title: `Chat ${id}`
      }))

    const initialRoot = renderSheet(
      downloadedUpdate({
        state: 'ready',
        impact: {
          chats: makeChats(['1', '2', '3', '4', '5']),
          unconfirmableActiveChatCount: 0,
          terminalPtyIds: [],
          plainSshTerminals: []
        }
      })
    )
    const initialList = initialRoot.findByProps({ testID: 'host-orca-restart-impact-list' })
    expect(initialList.type).toBe('ScrollView')
    const initialTexts = allTexts(initialRoot)
    for (const id of ['1', '2', '3', '4', '5']) {
      expect(initialTexts).toContain(`Chat ${id}`)
    }
    expect(initialTexts.some((line) => /\bmore\b/i.test(line))).toBe(false)

    // After [1,2,3,4,5] -> [1,2,3,4,6], every chat is rendered and Chat 6 is surfaced first and tagged New.
    const swappedRoot = renderSheet(
      downloadedUpdate({
        state: 'ready',
        impact: {
          chats: makeChats(['1', '2', '3', '4', '6']),
          unconfirmableActiveChatCount: 0,
          terminalPtyIds: [],
          plainSshTerminals: []
        },
        addedChatIds: ['6']
      })
    )
    const swappedRows = swappedRoot.findAll(
      (node) =>
        isHost(node, 'View') &&
        typeof node.props.testID === 'string' &&
        node.props.testID.startsWith('restart-impact-chat-')
    )
    expect(swappedRows.map((node) => node.props.testID)).toEqual([
      'restart-impact-chat-6',
      'restart-impact-chat-1',
      'restart-impact-chat-2',
      'restart-impact-chat-3',
      'restart-impact-chat-4'
    ])
    const chat6Texts = allTexts(swappedRows[0])
    expect(chat6Texts).toContain('Chat 6')
    expect(chat6Texts).toContain('New')
    const notice = swappedRoot.find(
      (node) => isHost(node, 'Text') && node.props.testID === 'host-orca-new-chats-notice'
    )
    expect(textContent(notice)).toContain('1 new active chat started')

    // Untitled or duplicate-titled chats remain individually identifiable without leaking hidden Quick Chat data.
    const untitledRoot = renderSheet(
      downloadedUpdate({
        state: 'ready',
        impact: {
          chats: [
            { sessionId: 'sess-alpha', agent: 'claude', worktreeId: null, title: null },
            { sessionId: 'sess-beta', agent: 'claude', worktreeId: null, title: null },
            { sessionId: 'sess-dup-1', agent: 'codex', worktreeId: null, title: 'Fix bug' },
            { sessionId: 'sess-dup-2', agent: 'codex', worktreeId: null, title: 'Fix bug' }
          ],
          unconfirmableActiveChatCount: 2,
          terminalPtyIds: [],
          plainSshTerminals: []
        }
      })
    )
    const untitledTexts = allTexts(untitledRoot)
    expect(untitledTexts).toContain('sess-alpha')
    expect(untitledTexts).toContain('sess-beta')
    expect(untitledTexts.some((line) => line.includes('sess-dup-1'))).toBe(true)
    expect(untitledTexts.some((line) => line.includes('sess-dup-2'))).toBe(true)
    expect(
      untitledTexts.some((line) => line.includes('2 other active sessions (such as Quick Chat'))
    ).toBe(true)
  })

  it('renders distinct relay/stop-chats guidance without claiming a fake hidden session when confirmation is not accepted (R44)', () => {
    const root = renderSheet(
      downloadedUpdate({
        state: 'ready',
        impact: {
          chats: [
            { sessionId: 'visible', agent: 'claude', worktreeId: null, title: 'Visible chat' }
          ],
          unconfirmableActiveChatCount: 0,
          terminalPtyIds: [],
          plainSshTerminals: []
        },
        confirmationNotAccepted: true
      })
    )
    const texts = allTexts(root)
    expect(texts).toContain('Visible chat')
    expect(texts).toContain('Check again')
    expect(texts).not.toContain('Restart Orca')
    expect(texts.some((line) => line.includes('Quick Chat'))).toBe(false)
    const notice = root.find(
      (node) =>
        isHost(node, 'Text') && node.props.testID === 'host-orca-confirmation-rejected-notice'
    )
    const message = textContent(notice)
    expect(message).toContain('paired desktop relay')
    expect(message).toContain('connect directly')
    expect(message).toContain('stop the active chats')
  })
})
