import { act, cleanup, render } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import { BrowserGuestLayer } from "./browser-guest-layer"

const mocks = vi.hoisted(() => ({
  emit: vi.fn<(state: { tabId: string; mounted: boolean }) => void>(),
  browserAction: vi.fn<(args: object) => Promise<{ guests: [] }>>(async () => ({
    guests: [],
  })),
}))
vi.mock("@/lib/platform", () => ({
  isLocalDesktop: () => true,
  subscribe: async (_event: string, handler: (state: object) => void) => {
    mocks.emit.mockImplementation(handler)
    return () => {}
  },
}))
vi.mock("./browser-actions", () => ({ browserAction: mocks.browserAction }))
vi.mock("./browser-page-prompt", () => ({ BrowserPagePrompt: () => null }))

afterEach(cleanup)

it("网页挂上时编号还没到，就等到了再接上；已移除的不再接", async () => {
  const { container } = render(<BrowserGuestLayer />)
  await act(async () => {})
  const attached = () =>
    mocks.browserAction.mock.calls
      .map(([args]) => args)
      .filter((args) => "webContentsId" in args)
  const mount = (tabId: string) => {
    mocks.emit({ tabId, mounted: true })
    const view = container.querySelector("webview:last-of-type")!
    const getWebContentsId = vi.fn((): number => {
      throw new Error("not ready")
    })
    Object.assign(view, { getWebContentsId })
    view.dispatchEvent(new Event("did-attach"))
    return getWebContentsId
  }
  const kept = mount("kept")
  const removed = mount("removed")
  mocks.emit({ tabId: "removed", mounted: false })
  expect(attached()).toEqual([])

  kept.mockReturnValue(7)
  removed.mockReturnValue(8)
  await vi.waitFor(() => expect(attached()).toHaveLength(1))
  await new Promise((resolve) => setTimeout(resolve, 40))
  expect(attached()).toEqual([
    { action: "attach_guest", tabId: "kept", webContentsId: 7 },
  ])
})
