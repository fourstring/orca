import { useState } from 'react'
import { defineFixture } from '../../component-fixtures/component-fixture'
import type { AuxiliaryWorkspaceBinding } from '../../../../shared/multi-window/window-descriptor-types'
import { AuxiliaryTitlebarStrip, type AuxiliaryTitlebarStripProps } from './AuxiliaryTitlebarStrip'

function MockDesktopWindowControls(): React.JSX.Element {
  return (
    <div className="flex h-full flex-row items-center">
      <button type="button" className="window-controls-btn" aria-label="Minimize">
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M0 5h10v1H0z" fill="currentColor" />
        </svg>
      </button>
      <button type="button" className="window-controls-btn" aria-label="Maximize">
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M0 0v10h10V0H0zm9 9H1V1h8v8z" fill="currentColor" />
        </svg>
      </button>
      <button
        type="button"
        className="window-controls-btn window-controls-close"
        aria-label="Close"
      >
        <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M1 0L0 1l4 4-4 4 1 1 4-4 4 4 1-1-4-4 4-4-1-1-4 4-4-4z" fill="currentColor" />
        </svg>
      </button>
    </div>
  )
}

function AuxiliaryWindowFrame({ children }: { children: React.ReactNode }): React.JSX.Element {
  return (
    <div className="bg-background text-foreground">
      {children}
      <div className="flex h-16 items-center justify-center bg-sidebar text-xs text-muted-foreground">
        Auxiliary workbench surface
      </div>
    </div>
  )
}

function InteractiveTitlebarStrip({
  initialBinding,
  ...rest
}: Omit<AuxiliaryTitlebarStripProps, 'binding' | 'onTogglePin' | 'onRequestRedock'> & {
  initialBinding: AuxiliaryWorkspaceBinding
}): React.JSX.Element {
  const [binding, setBinding] = useState<AuxiliaryWorkspaceBinding>(initialBinding)

  return (
    <AuxiliaryWindowFrame>
      <AuxiliaryTitlebarStrip
        {...rest}
        binding={binding}
        onTogglePin={() =>
          setBinding((current) =>
            current.mode === 'pin'
              ? { mode: 'follow' }
              : { mode: 'pin', worktreeId: 'wt-orca-main', executionHostId: null }
          )
        }
        onRequestRedock={() => {}}
      />
    </AuxiliaryWindowFrame>
  )
}

const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 120))

export const followModeDesktop = defineFixture({
  width: 720,
  render: () => (
    <AuxiliaryWindowFrame>
      <AuxiliaryTitlebarStrip
        surfaceTitle="Right Sidebar"
        workspaceName="orca"
        branchName="feat/multi-window"
        binding={{ mode: 'follow' }}
        platform="win32"
        trailingControls={<MockDesktopWindowControls />}
        onTogglePin={() => {}}
        onRequestRedock={() => {}}
      />
    </AuxiliaryWindowFrame>
  )
})

export const pinnedRemoteWorkspace = defineFixture({
  width: 640,
  render: () => (
    <AuxiliaryWindowFrame>
      <AuxiliaryTitlebarStrip
        surfaceTitle="Review"
        workspaceName="payments-platform-service"
        branchName="feat/very-long-cross-window-review-branch-truncation-check"
        environmentLabel="SSH · prod-east-01"
        binding={{
          mode: 'pin',
          worktreeId: 'wt-payments-remote',
          executionHostId: 'ssh:prod-east-01'
        }}
        platform="darwin"
        onTogglePin={() => {}}
        onRequestRedock={() => {}}
      />
    </AuxiliaryWindowFrame>
  )
})

export const interactiveToggleFollowToPin = defineFixture({
  width: 720,
  render: () => (
    <InteractiveTitlebarStrip
      surfaceTitle="Right Sidebar"
      workspaceName="orca"
      branchName="feat/multi-window"
      platform="win32"
      trailingControls={<MockDesktopWindowControls />}
      initialBinding={{ mode: 'follow' }}
    />
  ),
  interact: async (frame: HTMLElement) => {
    const pill = frame.querySelector<HTMLButtonElement>(
      '[data-testid="auxiliary-workspace-binding-pill"]'
    )
    pill?.click()
    await settle()
  }
})

export const defaultNarrow480Desktop = defineFixture({
  width: 480,
  render: () => (
    <AuxiliaryWindowFrame>
      <AuxiliaryTitlebarStrip
        surfaceTitle="Right Sidebar"
        workspaceName="payments-api"
        branchName="feat/multi-window-review"
        environmentLabel="SSH · prod-east-01"
        binding={{ mode: 'follow' }}
        platform="win32"
        trailingControls={<MockDesktopWindowControls />}
        onTogglePin={() => {}}
        onRequestRedock={() => {}}
      />
    </AuxiliaryWindowFrame>
  )
})

export const minimumCompact320 = defineFixture({
  width: 320,
  render: () => (
    <AuxiliaryWindowFrame>
      <AuxiliaryTitlebarStrip
        surfaceTitle="Right Sidebar"
        workspaceName="payments-api"
        branchName="feat/multi-window-review"
        environmentLabel="SSH · prod-east-01"
        binding={{
          mode: 'pin',
          worktreeId: 'wt-payments-remote',
          executionHostId: 'ssh:prod-east-01'
        }}
        platform="win32"
        trailingControls={<MockDesktopWindowControls />}
        onTogglePin={() => {}}
        onRequestRedock={() => {}}
      />
    </AuxiliaryWindowFrame>
  )
})
