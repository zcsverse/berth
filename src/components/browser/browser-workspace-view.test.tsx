import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BrowserWorkspaceTab } from "@/lib/files/file-workspace-tab"
import type { BrowserActionRequest } from "./browser-actions"
import { BrowserWorkspaceView } from "./browser-workspace-view"

const mocks = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  return {
    listeners,
    remote: false,
    browserAction: vi.fn<(args: BrowserActionRequest) => Promise<unknown>>(),
    reportSelection: vi.fn(),
    showMenu: vi.fn(),
    toastError: vi.fn(),
    emit(event: string, payload: unknown) {
      for (const handler of listeners.get(event) ?? []) {
        handler(payload)
      }
    },
  }
})

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
}))

vi.mock("@/lib/platform", () => ({
  openUrl: vi.fn(async () => {}),
  revealItemInDir: vi.fn(async () => {}),
  subscribe: vi.fn(
    async (event: string, handler: (payload: unknown) => void) => {
      let set = mocks.listeners.get(event)
      if (!set) {
        set = new Set()
        mocks.listeners.set(event, set)
      }
      set.add(handler)
      return () => {
        set?.delete(handler)
      }
    }
  ),
}))

vi.mock("@/lib/transport/detect", () => ({
  isRemoteBrowser: () => mocks.remote,
}))

vi.mock("@/lib/transport", () => ({
  hubSyncList: vi.fn(async () => []),
  getTransport: () => ({
    call: vi.fn(async () => ({})),
  }),
}))

vi.mock("@/lib/notify", () => ({
  toast: {
    error: (...args: unknown[]) => mocks.toastError(...args),
  },
}))

vi.mock("@/contexts/settings-workspace-context", () => ({
  useSettingsWorkspace: () => ({ isActive: false }),
}))

vi.mock("@/components/files/file-viewer-runtime", () => ({
  FILE_TOOLBAR_BUTTON: "toolbar-btn",
  FileViewerToolbar: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
}))

vi.mock("@/pointer", () => ({
  copyPlainToClipboard: vi.fn(async () => true),
  useOptionalPointer: () => ({
    reportSelection: mocks.reportSelection,
    showMenu: mocks.showMenu,
  }),
}))

vi.mock("./browser-actions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./browser-actions")>()
  return {
    ...actual,
    browserAction: (args: BrowserActionRequest) => mocks.browserAction(args),
  }
})

vi.mock("./remote-browser-canvas", () => ({
  RemoteBrowserCanvas: () => <div data-testid="remote-browser-canvas" />,
}))

function makeBrowserTab(
  overrides: Partial<BrowserWorkspaceTab> = {}
): BrowserWorkspaceTab {
  return {
    id: "browser:tab-1",
    kind: "browser",
    url: "https://example.com/guide",
    folderId: null,
    title: "Guide",
    description: "https://example.com/guide",
    path: null,
    loading: false,
    saveState: "idle",
    saveError: null,
    readonly: true,
    ...overrides,
  }
}

function defaultActionHandler(args: BrowserActionRequest): Promise<unknown> {
  if (args.action === "nav_state") {
    return Promise.resolve({
      canGoBack: false,
      canGoForward: false,
      isLoading: false,
    })
  }
  if (args.action === "zoom") {
    return Promise.resolve({ percent: 100 })
  }
  return Promise.resolve({})
}

async function flush(ms = 0) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

describe("BrowserWorkspaceView 文档上下文同步", () => {
  beforeEach(() => {
    vi.useFakeTimers()
    mocks.listeners.clear()
    mocks.remote = false
    mocks.browserAction.mockReset()
    mocks.browserAction.mockImplementation(defaultActionHandler)
    mocks.reportSelection.mockReset()
    mocks.showMenu.mockReset()
    mocks.toastError.mockReset()
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver
  })

  afterEach(() => {
    cleanup()
    vi.useRealTimers()
  })

  it("加载途中关掉标签：不再查已不存在的标签，也不弹错误", async () => {
    let loaded = () => {}
    mocks.browserAction.mockImplementation(async (args) => {
      if (args.action === "open")
        await new Promise<void>((resolve) => {
          loaded = resolve
        })
      if (args.action === "nav_state") throw new Error("tab not found")
      return {}
    })
    const view = render(
      <BrowserWorkspaceView tab={makeBrowserTab()} visible active />
    )
    view.unmount()
    await act(async () => loaded())
    expect(mocks.toastError).not.toHaveBeenCalled()
  })

  it("保存到来源按钮仅在非远程且页面可采集时启用，点击打开极简弹窗且默认开关均为开启", async () => {
    const tab = makeBrowserTab()
    const view = render(<BrowserWorkspaceView tab={tab} visible active />)

    const saveBtn = screen.getByRole("button", { name: "saveToSource" })
    expect((saveBtn as HTMLButtonElement).disabled).toBe(false)

    // 点击按钮打开弹窗，两个开关默认均为开启
    fireEvent.click(saveBtn)
    await flush(0)
    expect(screen.getByRole("dialog")).toBeTruthy()
    const switches = screen.getAllByRole("switch")
    expect(switches).toHaveLength(2)
    expect(switches[0].getAttribute("aria-checked")).toBe("true")
    expect(switches[1].getAttribute("aria-checked")).toBe("true")

    // 关闭弹窗后验证 about:blank 禁用态与远程无头模式隐藏态
    fireEvent.click(screen.getByRole("button", { name: "saveSourceCancel" }))
    await flush(0)
    expect(screen.queryByRole("dialog")).toBeNull()

    // about:blank 时按钮禁用
    view.rerender(
      <BrowserWorkspaceView
        tab={makeBrowserTab({ url: "about:blank", title: "Blank" })}
        visible
        active
      />
    )
    const disabledBtn = screen.getByRole("button", {
      name: "saveToSource",
    }) as HTMLButtonElement
    expect(disabledBtn.disabled).toBe(true)

    // 远程无头模式下不渲染该按钮
    mocks.remote = true
    view.rerender(<BrowserWorkspaceView tab={tab} visible active />)
    expect(screen.queryByRole("button", { name: "saveToSource" })).toBeNull()
  })

  it("地址栏平时只突出域名，没提交的输入不留着", async () => {
    const tab = makeBrowserTab({ url: "http://example.com/guide?a=1" })
    const view = render(<BrowserWorkspaceView tab={tab} visible active />)
    const shown = () => view.container.querySelector("[data-browser-address]")
    expect(shown()?.textContent).toBe("example.com/guide?a=1")
    expect(screen.getByRole("img", { name: "notSecure" })).toBeTruthy()

    const input = screen.getByRole("textbox")
    fireEvent.focus(input)
    expect(shown()).toBeNull()
    fireEvent.change(input, { target: { value: "https://bank.example" } })
    fireEvent.blur(input)
    expect(shown()?.textContent).toBe("example.com/guide?a=1")
  })

  it("切到别的窗口再回来，地址栏输到一半的还在", () => {
    render(<BrowserWorkspaceView tab={makeBrowserTab()} visible active />)
    const input = screen.getByRole<HTMLInputElement>("textbox")
    act(() => input.focus())
    fireEvent.change(input, { target: { value: "half-typed" } })
    // 窗口失焦：派发 blur，但 activeElement 不变
    fireEvent.blur(input)
    fireEvent.focus(input)
    expect(input.value).toBe("half-typed")
    act(() => input.blur())
    expect(input.value).toBe("https://example.com/guide")
  })

  it("焦点在网页里时，主进程转来的快捷键只作用于那个标签", async () => {
    render(<BrowserWorkspaceView tab={makeBrowserTab()} visible active />)
    await act(async () => {})
    const send = (tabId: string, shortcut: string) =>
      act(() => mocks.emit("browser://shortcut", { tabId, shortcut }))
    const did = (action: string) =>
      mocks.browserAction.mock.calls.some(([args]) => args.action === action)
    send("browser:other", "reload")
    expect(did("reload")).toBe(false)
    send("browser:tab-1", "reload")
    expect(did("reload")).toBe(true)
    send("browser:tab-1", "devtools")
    expect(did("devtools")).toBe(true)
    send("browser:tab-1", "find")
    expect(
      screen.getByRole("textbox", { name: "findPlaceholder" })
    ).toBeTruthy()
    send("browser:tab-1", "address")
    expect(document.activeElement).toBe(
      screen.getByRole("textbox", { name: "addressPlaceholder" })
    )
  })

  it("可见但失去 active（切项目 / 分屏点另一侧）时网页与地址栏仍显示", async () => {
    const rect = vi
      .spyOn(HTMLElement.prototype, "getBoundingClientRect")
      .mockReturnValue({
        left: 10,
        top: 20,
        width: 800,
        height: 600,
      } as DOMRect)
    const tab = makeBrowserTab()
    const view = render(<BrowserWorkspaceView tab={tab} visible active />)
    await flush(0)

    view.rerender(<BrowserWorkspaceView tab={tab} visible active={false} />)
    await flush(0)
    const bounds = mocks.browserAction.mock.calls
      .map(([args]) => args)
      .filter((args) => args.action === "bounds")
    expect(bounds.at(-1)).toEqual(
      expect.objectContaining({ visible: true, width: 800, height: 600 })
    )
    expect(screen.getByDisplayValue(tab.url)).toBeTruthy()

    view.rerender(
      <BrowserWorkspaceView tab={tab} visible={false} active={false} />
    )
    await flush(0)
    const hidden = mocks.browserAction.mock.calls
      .map(([args]) => args)
      .filter((args) => args.action === "bounds")
    expect(hidden.at(-1)).toEqual(expect.objectContaining({ visible: false }))
    cleanup()
    rect.mockRestore()
  })
})
