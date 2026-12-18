import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { BrowserWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { workspaceTabContextDocumentId } from "@/lib/files/workspace-context-registry"
import {
  registerDocument,
  resetDocumentContextStore,
  useDocumentContextStore,
} from "@/stores/document-context-store"
import type {
  BrowserActionRequest,
  BrowserExtractedArticle,
  BrowserNavStateEvent,
} from "./browser-actions"
import { BrowserWorkspaceView } from "./browser-workspace-view"

const mocks = vi.hoisted(() => {
  const listeners = new Map<string, Set<(payload: unknown) => void>>()
  return {
    listeners,
    remote: false,
    browserAction: vi.fn<(args: BrowserActionRequest) => Promise<unknown>>(),
    reportSelection: vi.fn(),
    showMenu: vi.fn(),
    closeMenu: vi.fn(),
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

vi.mock("@/lib/native-occlusion", () => ({
  NATIVE_OCCLUDER_ATTR: "data-native-occluder",
  subscribeNativeOcclusion: () => () => {},
}))

vi.mock("@/lib/notify", () => ({
  toast: {
    error: (...args: unknown[]) => mocks.toastError(...args),
  },
}))

vi.mock("@/hooks/use-send-to-agent", () => ({
  useSendToAgent: () => ({ send: vi.fn(async () => {}) }),
}))

vi.mock("@/contexts/settings-workspace-context", () => ({
  useSettingsWorkspace: () => ({ isActive: false }),
}))

vi.mock("@/components/files/file-viewer-runtime", () => ({
  FILE_TOOLBAR_BUTTON: "toolbar-btn",
  FileTabButton: () => null,
  FileViewerToolbar: ({ children }: { children?: React.ReactNode }) => (
    <div>{children}</div>
  ),
}))

vi.mock("@/pointer", () => ({
  copyPlainToClipboard: vi.fn(async () => true),
  useOptionalPointer: () => ({
    isMenuOpen: false,
    reportSelection: mocks.reportSelection,
    showMenu: mocks.showMenu,
    closeMenu: mocks.closeMenu,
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

function makeArticle(
  overrides: Partial<BrowserExtractedArticle> = {}
): BrowserExtractedArticle {
  return {
    tabId: "browser:tab-1",
    url: "https://example.com/guide",
    canonicalUrl: null,
    navigationRevision: 3,
    title: "Guide — Example",
    author: null,
    published: null,
    siteName: "Example",
    capturedAt: "2026-12-17T06:00:00.000Z",
    markdown: "# Guide\n\nHello workspace context.",
    images: [],
    outline: [{ label: "Guide", level: 1, line: 1 }],
    selection: null,
    textLength: 31,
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
    resetDocumentContextStore()
    mocks.listeners.clear()
    mocks.remote = false
    mocks.browserAction.mockReset()
    mocks.browserAction.mockImplementation(defaultActionHandler)
    mocks.reportSelection.mockReset()
    mocks.showMenu.mockReset()
    mocks.closeMenu.mockReset()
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

  it("页面加载完成后提取正文并按统一 id 登记文档上下文与划选文字", async () => {
    const tab = makeBrowserTab()
    const article = makeArticle({ selection: "Hello workspace context." })
    mocks.browserAction.mockImplementation((args) => {
      if (args.action === "nav_state") {
        return Promise.resolve({
          canGoBack: false,
          canGoForward: false,
          isLoading: true,
        })
      }
      if (args.action === "extract_article") return Promise.resolve(article)
      return defaultActionHandler(args)
    })

    render(<BrowserWorkspaceView tab={tab} visible active />)

    // 页面处于加载态期间不应触发 extract_article
    await flush(350)
    expect(mocks.browserAction).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "extract_article" })
    )

    // 加载完成后经过 300ms 防抖再提取并登记
    await act(async () => {
      mocks.emit("browser://nav-state", {
        tabId: tab.id,
        canGoBack: false,
        canGoForward: false,
        isLoading: false,
      } satisfies BrowserNavStateEvent)
    })
    await flush(299)
    expect(mocks.browserAction).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "extract_article" })
    )

    await flush(1)
    expect(mocks.browserAction).toHaveBeenCalledWith({
      action: "extract_article",
      tabId: tab.id,
      includeCleanHtml: false,
    })
    expect(useDocumentContextStore.getState().current?.document).toEqual({
      id: workspaceTabContextDocumentId(tab),
      kind: "browser",
      title: "Guide — Example",
      path: null,
      url: "https://example.com/guide",
      mime: "text/markdown",
      content: "# Guide\n\nHello workspace context.",
      revision: "3",
    })
    expect(mocks.reportSelection).toHaveBeenLastCalledWith({
      excerpt: "Hello workspace context.",
      editable: false,
      source: {
        identity: {
          type: "url",
          url: "https://example.com/guide",
          title: "Guide — Example",
        },
        excerpt: "Hello workspace context.",
      },
    })
  })

  it("快速切页时丢弃旧页迟到响应，不把旧页内容覆盖到新页", async () => {
    const pageA = makeBrowserTab({
      url: "https://example.com/page-a",
      title: "Page A",
    })
    const pageB = makeBrowserTab({
      url: "https://example.com/page-b",
      title: "Page B",
    })

    let resolvePageA!: (value: BrowserExtractedArticle) => void
    const pendingPageA = new Promise<BrowserExtractedArticle>((resolve) => {
      resolvePageA = resolve
    })
    let extractCalls = 0
    mocks.browserAction.mockImplementation((args) => {
      if (args.action === "extract_article") {
        extractCalls += 1
        if (extractCalls === 1) return pendingPageA
        return Promise.resolve(
          makeArticle({
            url: pageB.url,
            title: "Page B — Real",
            navigationRevision: 2,
            markdown: "# Page B\n\nFresh content",
          })
        )
      }
      return defaultActionHandler(args)
    })

    const view = render(<BrowserWorkspaceView tab={pageA} visible active />)
    // 等待原生 WebView 初始化完成并触发第一页的提取请求（保持在途未返回）
    await flush(0)
    await flush(300)
    expect(extractCalls).toBe(1)

    // 用户快速切到第二页并完成提取
    view.rerender(<BrowserWorkspaceView tab={pageB} visible active />)
    await flush(300)
    expect(extractCalls).toBe(2)
    expect(useDocumentContextStore.getState().current?.document).toEqual(
      expect.objectContaining({
        id: pageB.id,
        url: pageB.url,
        title: "Page B — Real",
        content: "# Page B\n\nFresh content",
        revision: "2",
      })
    )

    // 第一页的慢响应此时到达，必须被丢弃
    await act(async () => {
      resolvePageA(
        makeArticle({
          url: pageA.url,
          title: "Page A — Stale",
          navigationRevision: 1,
          markdown: "# Page A\n\nStale content",
        })
      )
      await Promise.resolve()
    })
    expect(useDocumentContextStore.getState().current?.document).toEqual(
      expect.objectContaining({
        id: pageB.id,
        url: pageB.url,
        title: "Page B — Real",
        content: "# Page B\n\nFresh content",
        revision: "2",
      })
    )
  })

  it("后台隐藏 Tab 与 about:blank 不提取正文，不抢占前台上下文", async () => {
    const foregroundDoc = {
      id: "file:/repo/README.md",
      kind: "markdown",
      title: "README.md",
      path: "/repo/README.md",
      content: "# Foreground",
    }
    registerDocument(foregroundDoc)

    const view = render(
      <BrowserWorkspaceView tab={makeBrowserTab()} visible active={false} />
    )
    await flush(400)
    expect(mocks.browserAction).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "extract_article" })
    )
    expect(useDocumentContextStore.getState().current?.document).toEqual(
      foregroundDoc
    )

    view.rerender(
      <BrowserWorkspaceView
        tab={makeBrowserTab({ url: "about:blank", title: "Blank" })}
        visible
        active
      />
    )
    await flush(400)
    expect(mocks.browserAction).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "extract_article" })
    )
    expect(useDocumentContextStore.getState().current?.document).toEqual(
      foregroundDoc
    )
  })

  it("extract_article 失败或远程模式时静默降级，保留宿主基础记录且不弹错误提示", async () => {
    const tab = makeBrowserTab()
    const hostFallback = {
      id: tab.id,
      kind: "browser",
      title: tab.title,
      path: null,
      url: tab.url,
      content: null,
    }
    registerDocument(hostFallback)
    mocks.browserAction.mockImplementation((args) => {
      if (args.action === "extract_article") {
        return Promise.reject(new Error("unsupported"))
      }
      return defaultActionHandler(args)
    })

    const view = render(<BrowserWorkspaceView tab={tab} visible active />)
    await flush(350)
    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(useDocumentContextStore.getState().current?.document).toEqual(
      hostFallback
    )

    // 远程无头模式下不调用 extract_article
    mocks.browserAction.mockClear()
    mocks.remote = true
    view.rerender(
      <BrowserWorkspaceView
        tab={makeBrowserTab({ url: "https://example.com/remote" })}
        visible
        active
      />
    )
    await flush(350)
    expect(mocks.browserAction).not.toHaveBeenCalledWith(
      expect.objectContaining({ action: "extract_article" })
    )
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

  it("SPA 异步更新标题触发重新提取，且切离浏览器 Tab 时立即清理网页选区", async () => {
    let extractCount = 0
    mocks.browserAction.mockImplementation((args) => {
      if (args.action === "extract_article") {
        extractCount += 1
        return Promise.resolve(
          extractCount === 1
            ? makeArticle({
                title: "Loading...",
                markdown: "Loading...",
                selection: "Selected snippet",
                navigationRevision: 1,
              })
            : makeArticle({
                title: "Real Article",
                markdown: "# Real Article\n\nRendered body.",
                selection: "Selected snippet",
                navigationRevision: 2,
              })
        )
      }
      return defaultActionHandler(args)
    })

    const tab1 = makeBrowserTab({ title: "Loading..." })
    const view = render(<BrowserWorkspaceView tab={tab1} visible active />)
    await flush(0)
    await flush(320)
    expect(useDocumentContextStore.getState().current?.document.title).toBe(
      "Loading..."
    )
    expect(mocks.reportSelection).toHaveBeenLastCalledWith(
      expect.objectContaining({ excerpt: "Selected snippet" })
    )

    // SPA 异步渲染完成后标题变化，应重新提取正文
    const tab2 = makeBrowserTab({ title: "Real Article" })
    view.rerender(<BrowserWorkspaceView tab={tab2} visible active />)
    await flush(320)
    expect(useDocumentContextStore.getState().current?.document.content).toBe(
      "# Real Article\n\nRendered body."
    )

    // 切离浏览器 Tab 时应立即清理本视图持有的网页选区
    view.rerender(
      <BrowserWorkspaceView tab={tab2} visible={false} active={false} />
    )
    await flush(0)
    expect(mocks.reportSelection).toHaveBeenLastCalledWith(null)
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
