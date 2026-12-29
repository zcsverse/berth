import { act, cleanup, render } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import {
  usePluginViewsStore,
  type PluginSelectionAction,
} from "@/lib/plugins/plugin-views"
import { BrowserGuestLayer, setBrowserGuestShown } from "./browser-guest-layer"

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (payload: object) => void>(),
  close: vi.fn(),
  showMenu: vi.fn(),
  emit: vi.fn<(state: { tabId: string; mounted: boolean }) => void>(),
  browserAction: vi.fn<(args: object) => Promise<{ guests: [] }>>(async () => ({
    guests: [],
  })),
}))
vi.mock("@/lib/platform", () => ({
  isLocalDesktop: () => true,
  subscribe: async (event: string, handler: (state: object) => void) => {
    mocks.handlers.set(event, handler)
    if (event === "browser://guest") mocks.emit.mockImplementation(handler)
    return () => {}
  },
}))
vi.mock("next-intl", () => ({ useLocale: () => "zh-CN" }))
vi.mock("@/pointer", () => ({
  useOptionalPointer: () => ({ showMenu: mocks.showMenu }),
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

it("网页右键点了翻译：在原处打开面板并直接执行；换页、藏起来时关掉，只换锚点不关", async () => {
  const translate: PluginSelectionAction = {
    plugin: "translate",
    id: "translate",
    title: { en: "Translate", "zh-CN": "翻译" },
    icon: "languages",
    script: "scripts/translate.js",
    hasSettings: true,
  }
  usePluginViewsStore.setState({ selectionActions: [translate] })
  mocks.showMenu.mockReturnValue(mocks.close)
  render(<BrowserGuestLayer />)
  await act(async () => {})
  expect(mocks.browserAction).toHaveBeenCalledWith({
    action: "selection_actions",
    actions: [{ key: "translate/translate", title: "翻译" }],
  })

  const pick = () =>
    mocks.handlers.get("browser://selection-action")!({
      tabId: "a",
      key: "translate/translate",
      text: "hello",
      x: 30,
      y: 40,
      url: "https://a.com/x",
      title: "A",
    })
  const navigated = (tabId: string, url: string) =>
    mocks.handlers.get("browser://navigated")!({ tabId, url })

  // 菜单开着时标签已经切走
  pick()
  expect(mocks.showMenu).not.toHaveBeenCalled()

  setBrowserGuestShown("a", true)
  pick()
  expect(mocks.showMenu).toHaveBeenCalledWith(
    {
      excerpt: "hello",
      editable: false,
      source: {
        identity: { type: "url", url: "https://a.com/x", title: "A" },
        excerpt: "hello",
      },
    },
    { x: 30, y: 40 },
    translate
  )
  navigated("a", "https://a.com/x#part")
  navigated("b", "https://b.com/")
  expect(mocks.close).not.toHaveBeenCalled()
  navigated("a", "https://a.com/y")
  expect(mocks.close).toHaveBeenCalledTimes(1)

  pick()
  setBrowserGuestShown("a", false)
  expect(mocks.close).toHaveBeenCalledTimes(2)
})
