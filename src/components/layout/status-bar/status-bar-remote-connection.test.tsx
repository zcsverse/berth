import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { StatusBarRemoteConnection } from "@/components/layout/status-bar/status-bar-remote-connection"
import type {
  BerthRemoteBridge,
  RemoteConnectionStatus,
} from "@/lib/transport/detect"

type RemoteWindow = typeof window & {
  __BERTH_REMOTE__?: BerthRemoteBridge
}

function installMockRemoteBridge() {
  let listener: ((status: RemoteConnectionStatus) => void) | null = null
  const releaseHost = vi.fn()
  const claimConnectionStatusHost = vi.fn(() => releaseHost)
  const retryConnection = vi.fn()

  const bridge: BerthRemoteBridge = {
    isRemote: true,
    invoke: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    registerTerminalChannel: vi.fn(),
    deliverTerminalChannel: vi.fn(),
    isTerminalChannelAlive: vi.fn(() => false),
    subscribeConnectionStatus: vi.fn((handler) => {
      listener = handler
      handler({ offline: false, stalledMs: 0 })
      return () => {
        if (listener === handler) listener = null
      }
    }),
    claimConnectionStatusHost,
    retryConnection,
  }

  ;(window as RemoteWindow).__BERTH_REMOTE__ = bridge

  return {
    emit(status: RemoteConnectionStatus) {
      act(() => {
        listener?.(status)
      })
    },
    claimConnectionStatusHost,
    releaseHost,
    retryConnection,
  }
}

function renderComponent(visible = true) {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <StatusBarRemoteConnection visible={visible} />
    </NextIntlClientProvider>
  )
}

describe("StatusBarRemoteConnection", () => {
  afterEach(() => {
    delete (window as RemoteWindow).__BERTH_REMOTE__
  })

  it("renders nothing outside remote browser mode", () => {
    const { container } = renderComponent()
    expect(
      container.querySelector("[data-berth-status-remote-connection]")
    ).toBeNull()
  })

  it("stays hidden when healthy and renders stalled/offline status with retry", () => {
    const mock = installMockRemoteBridge()
    const { container } = renderComponent()

    expect(
      container.querySelector("[data-berth-status-remote-connection]")
    ).toBeNull()
    expect(mock.claimConnectionStatusHost).toHaveBeenCalledTimes(1)

    mock.emit({ offline: false, stalledMs: 7200 })
    expect(screen.getByText("Stalled: no response (7s)")).toBeDefined()
    expect(screen.getByText("7s")).toBeDefined()

    fireEvent.click(screen.getByRole("button", { name: "Retry" }))
    expect(mock.retryConnection).toHaveBeenCalledTimes(1)

    mock.emit({ offline: true, stalledMs: 0 })
    expect(screen.getByText("Network offline")).toBeDefined()
    expect(screen.getByText("Offline")).toBeDefined()

    mock.emit({ offline: false, stalledMs: 0 })
    expect(
      container.querySelector("[data-berth-status-remote-connection]")
    ).toBeNull()
  })

  it("releases fallback host claim when hidden or unmounted", () => {
    const mock = installMockRemoteBridge()
    const { rerender, unmount } = renderComponent(true)

    expect(mock.claimConnectionStatusHost).toHaveBeenCalledTimes(1)
    expect(mock.releaseHost).not.toHaveBeenCalled()

    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <StatusBarRemoteConnection visible={false} />
      </NextIntlClientProvider>
    )
    expect(mock.releaseHost).toHaveBeenCalledTimes(1)

    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <StatusBarRemoteConnection visible={true} />
      </NextIntlClientProvider>
    )
    expect(mock.claimConnectionStatusHost).toHaveBeenCalledTimes(2)

    unmount()
    expect(mock.releaseHost).toHaveBeenCalledTimes(2)
  })
})
