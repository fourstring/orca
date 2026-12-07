import { describe, expect, it } from 'vitest'
import { ORCA_BROWSER_PARTITION } from '../../../shared/browser/browser-session-partition'
import { DOC_PREVIEW_PARTITION } from '../../../shared/document-preview/doc-preview-scheme'
import { decideAuxiliaryWebviewAttach } from './auxiliary-window-webview-security'

describe('decideAuxiliaryWebviewAttach', () => {
  it('admits a valid plugin frame partition with a matching plugin frame URL', () => {
    expect(
      decideAuxiliaryWebviewAttach({
        partition: 'persist:orca-plugin-0123456789abcdef',
        src: 'orca-plugin-frame://0123456789abcdef/panel.html?rev=1'
      })
    ).toBe('admit-plugin')

    expect(
      decideAuxiliaryWebviewAttach({
        partition: 'persist:orca-plugin-0123456789abcdef',
        src: 'orca-plugin-frame://0123456789abcdef/__orca/declarative-host.html?entry=panel.mjs&rev=2'
      })
    ).toBe('admit-plugin')
  })

  it('rejects browser pane partitions', () => {
    expect(
      decideAuxiliaryWebviewAttach({
        partition: ORCA_BROWSER_PARTITION,
        src: 'https://example.com'
      })
    ).toBe('reject')

    expect(
      decideAuxiliaryWebviewAttach({
        partition: `persist:orca-browser-v1-${'a'.repeat(64)}`,
        src: 'about:blank'
      })
    ).toBe('reject')

    expect(
      decideAuxiliaryWebviewAttach({
        partition: ORCA_BROWSER_PARTITION,
        src: 'orca-plugin-frame://0123456789abcdef/panel.html'
      })
    ).toBe('reject')
  })

  it('rejects extension sidebar partitions and extension URLs', () => {
    expect(
      decideAuxiliaryWebviewAttach({
        partition: ORCA_BROWSER_PARTITION,
        src: 'data:text/html,orca-side-panel-attach-token-123'
      })
    ).toBe('reject')

    expect(
      decideAuxiliaryWebviewAttach({
        partition: 'persist:orca-browser-profile-work',
        src: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/sidepanel.html'
      })
    ).toBe('reject')

    expect(
      decideAuxiliaryWebviewAttach({
        partition: 'persist:orca-plugin-0123456789abcdef',
        src: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/sidepanel.html'
      })
    ).toBe('reject')
  })

  it('rejects doc-preview, empty/missing, malformed, and cross-plugin partitions or disallowed schemes', () => {
    expect(
      decideAuxiliaryWebviewAttach({
        partition: DOC_PREVIEW_PARTITION,
        src: 'orca-preview://grant-1/index.html'
      })
    ).toBe('reject')

    expect(
      decideAuxiliaryWebviewAttach({
        partition: '',
        src: 'orca-plugin-frame://0123456789abcdef/panel.html'
      })
    ).toBe('reject')

    expect(
      decideAuxiliaryWebviewAttach({
        partition: null,
        src: 'orca-plugin-frame://0123456789abcdef/panel.html'
      })
    ).toBe('reject')

    expect(decideAuxiliaryWebviewAttach({})).toBe('reject')

    expect(
      decideAuxiliaryWebviewAttach({
        partition: 'persist:orca-plugin-0123456789abcdef',
        src: 'orca-plugin-frame://fedcba9876543210/panel.html'
      })
    ).toBe('reject')

    expect(
      decideAuxiliaryWebviewAttach({
        partition: 'persist:orca-plugin-0123456789abcdef',
        src: 'https://example.com/panel.html'
      })
    ).toBe('reject')

    expect(
      decideAuxiliaryWebviewAttach({
        partition: 'persist:orca-plugin-0123456789abcdef',
        src: 'file:///etc/passwd'
      })
    ).toBe('reject')

    expect(
      decideAuxiliaryWebviewAttach({
        partition: 'persist:orca-plugin-0123456789abcdef',
        src: 'javascript:alert(1)'
      })
    ).toBe('reject')

    expect(
      decideAuxiliaryWebviewAttach({
        partition: 'persist:orca-plugin-0123456789abcdef',
        src: 'orca-plugin-frame://0123456789abcdef/'
      })
    ).toBe('reject')

    expect(
      decideAuxiliaryWebviewAttach({
        partition: 'persist:orca-plugin-0123456789abcdef',
        src: 'orca-plugin-frame://0123456789abcdef/sub%2Fsecret.html'
      })
    ).toBe('reject')

    expect(
      decideAuxiliaryWebviewAttach({
        partition: 'persist:orca-plugin-0123456789abcdef',
        src: 'orca-plugin-frame://user@0123456789abcdef:8080/panel.html'
      })
    ).toBe('reject')
  })
})
