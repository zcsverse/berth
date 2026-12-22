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
  confirm: vi.fn(async () => false),
}))

vi.mock("@/lib/devices", async (original) => ({
  ...(await original<object>()),
  useDeviceOverview: () => mocks.overview,
}))

vi.mock("@/lib/platform", async (original) => ({
  ...(await original<object>()),
  confirmDialog: mocks.confirm,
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

  it("hands a failed code chunk to the page and asks before a retry drops unsaved edits", async () => {
    const chunkError = Object.assign(new Error("Failed to load chunk /a.js"), {
      name: "ChunkLoadError",
    })
    // jsdom 没有 reportError
    const reported = vi.fn()
    vi.stubGlobal("reportError", reported)
    const onBeforeUnload = (event: Event) => event.preventDefault()
    window.addEventListener("beforeunload", onBeforeUnload)
    const onRender = vi.fn(() => {
      throw chunkError
    })
    const Chunk = () => onRender()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <PanelErrorBoundary>
          <Chunk />
        </PanelErrorBoundary>
      </NextIntlClientProvider>
    )
    expect(reported).toHaveBeenCalledWith(chunkError)

    onRender.mockClear()
    await act(async () => {
      fireEvent.click(document.querySelector("[data-panel-error-retry]")!)
    })
    expect(mocks.confirm).toHaveBeenCalledWith(en.PanelError.reloadUnsaved)
    // 只重新渲染会立刻再报同一个错：代码块失败时不走这条路
    expect(onRender).not.toHaveBeenCalled()

    vi.unstubAllGlobals()
    window.removeEventListener("beforeunload", onBeforeUnload)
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
