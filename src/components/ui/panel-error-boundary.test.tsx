import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { resetLocalAppVersionCacheForTest } from "@/components/devices/remote-device-version-notice"
import { useDeviceSnapshotStore, type NodeOverview } from "@/lib/devices"
import { deviceFolderId } from "@/lib/transport/device"
import { PanelErrorBoundary } from "./panel-error-boundary"

const mocks = vi.hoisted(() => ({
  overview: null as NodeOverview | null,
  localVersion: "0.39.1",
}))

vi.mock("@/lib/devices", async (original) => ({
  ...(await original<object>()),
  useDeviceOverview: () => mocks.overview,
}))

vi.mock("@/lib/updater", () => ({
  getCurrentAppVersion: () => Promise.resolve(mocks.localVersion),
}))

function Boom({ shouldThrow }: { shouldThrow: boolean }) {
  if (shouldThrow) {
    throw new TypeError(
      "Cannot read properties of undefined (reading 'replace')"
    )
  }
  return <div data-ok>Recovered panel</div>
}

describe("PanelErrorBoundary", () => {
  let consoleErrorSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    resetLocalAppVersionCacheForTest()
    mocks.overview = null
    mocks.localVersion = "0.39.1"
    useDeviceSnapshotStore.setState({ devices: [] })
    consoleErrorSpy = vi.spyOn(console, "error").mockImplementation(() => {})
  })

  afterEach(() => {
    consoleErrorSpy.mockRestore()
  })

  it("isolates render errors with readable details and recovers on retry", () => {
    let shouldThrow = true
    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={en}>
        <PanelErrorBoundary label="sidebar:group" resetKey="group:1">
          <Boom shouldThrow={shouldThrow} />
        </PanelErrorBoundary>
      </NextIntlClientProvider>
    )

    expect(screen.getByRole("alert")).toBeTruthy()
    expect(screen.getByText(en.PanelError.title)).toBeTruthy()
    expect(
      document.querySelector("[data-panel-error-detail]")?.textContent
    ).toContain("Cannot read properties of undefined")

    shouldThrow = false
    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <PanelErrorBoundary label="sidebar:group" resetKey="group:1">
          <Boom shouldThrow={shouldThrow} />
        </PanelErrorBoundary>
      </NextIntlClientProvider>
    )
    fireEvent.click(document.querySelector("[data-panel-error-retry]")!)
    expect(screen.getByText("Recovered panel")).toBeTruthy()
  })

  it("automatically clears the error state when resetKey changes", () => {
    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={en}>
        <PanelErrorBoundary resetKey="group:1">
          <Boom shouldThrow />
        </PanelErrorBoundary>
      </NextIntlClientProvider>
    )

    expect(screen.getByRole("alert")).toBeTruthy()

    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <PanelErrorBoundary resetKey="tasks:1">
          <Boom shouldThrow={false} />
        </PanelErrorBoundary>
      </NextIntlClientProvider>
    )
    expect(screen.getByText("Recovered panel")).toBeTruthy()
  })

  it("surfaces a remote version mismatch warning when a remote device panel errors", async () => {
    mocks.overview = {
      host: "linux-box",
      os: "linux",
      version: "0.38.9",
      projects: [],
    }
    useDeviceSnapshotStore.setState({
      devices: [
        {
          id: 2,
          name: "Linux Workstation",
          target: "kkp@100.0.0.1",
          localDir: "/tmp/dev",
          shown: [],
        },
      ],
    })

    await act(async () => {
      render(
        <NextIntlClientProvider locale="en" messages={en}>
          <PanelErrorBoundary
            resetKey="group:-2000001"
            folderId={deviceFolderId(2, 1)}
          >
            <Boom shouldThrow />
          </PanelErrorBoundary>
        </NextIntlClientProvider>
      )
    })

    const warning = await screen.findByText(
      /Linux Workstation.*0\.38\.9.*0\.39\.1/
    )
    expect(warning).toBeTruthy()
  })
})
