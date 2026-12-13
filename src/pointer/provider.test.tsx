import { fireEvent, render, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { useEffect } from "react"
import { describe, expect, it, vi, beforeEach } from "vitest"

import {
  usePluginViewsStore,
  type PluginSelectionAction,
} from "@/lib/plugins/plugin-views"
import enMessages from "@/i18n/messages/en.json"
import { resolvePointerMode } from "./capture"
import { PointerProvider, usePointer } from "./provider"
import type { PointerSelection, PointerSelectionAction } from "./types"

vi.mock("@/contexts/settings-workspace-context", () => ({
  useSettingsWorkspace: () => ({
    openSettings: vi.fn(),
  }),
}))

vi.mock("./clipboard", () => ({
  copyPlainToClipboard: vi.fn(async () => true),
  copySourceToClipboard: vi.fn(async () => true),
}))

const pluginViewMocks = vi.hoisted(() => ({
  runPluginAction: vi.fn(async () => ({
    text: "translated text",
    meta: "Mock Engine",
  })),
  cancelPluginAction: vi.fn(async () => undefined),
}))

vi.mock("@/lib/plugins/plugin-views", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/plugins/plugin-views")
  >("@/lib/plugins/plugin-views")
  return {
    ...actual,
    runPluginAction: pluginViewMocks.runPluginAction,
    cancelPluginAction: pluginViewMocks.cancelPluginAction,
  }
})

const MOCK_TRANSLATE_ACTION: PluginSelectionAction = {
  plugin: "translate",
  id: "translate",
  title: { en: "Translate", "zh-CN": "翻译" },
  icon: "languages",
  script: "scripts/translate.js",
  hasSettings: true,
}

vi.mock("@/lib/notify", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}))

const platformMocks = vi.hoisted(() => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
}))

vi.mock("@/lib/platform", () => platformMocks)

describe("PointerProvider Floating Action Pill Toolbar", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    usePluginViewsStore.setState({
      selectionActions: [MOCK_TRANSLATE_ACTION],
    })
  })

  function renderWithProvider(ui: React.ReactNode) {
    return render(
      <NextIntlClientProvider locale="en" messages={enMessages}>
        <PointerProvider>{ui}</PointerProvider>
      </NextIntlClientProvider>
    )
  }

  it("renders children without showing toolbar initially", () => {
    const { getByText, queryByRole } = renderWithProvider(
      <div>Hello world</div>
    )
    expect(getByText("Hello world")).not.toBeNull()
    expect(queryByRole("toolbar")).toBeNull()
  })

  it("shows floating pill toolbar when contextmenu is triggered with valid selection", async () => {
    const { getByText, getByRole, queryByRole } = renderWithProvider(
      <div>Sample text content</div>
    )

    // Mock DOM selection
    const textNode = getByText("Sample text content")
    const range = document.createRange()
    range.selectNodeContents(textNode)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    fireEvent.contextMenu(textNode)

    await waitFor(() => {
      expect(getByRole("toolbar", { name: "Selection Actions" })).not.toBeNull()
    })

    expect(getByText("Copy content")).not.toBeNull()
    expect(getByText("Translate")).not.toBeNull()

    fireEvent.keyDown(window, { key: "Escape" })
    await waitFor(() => {
      expect(queryByRole("toolbar")).toBeNull()
    })
  })

  it("opens the same copy-source action for a native element locator", async () => {
    function OpenNativeMenu() {
      const pointer = usePointer()
      return (
        <button
          type="button"
          onClick={() =>
            pointer.showMenu(
              {
                excerpt: "1,280",
                editable: false,
                source: {
                  identity: { type: "file", path: "/repo/q3.docx" },
                  span: {
                    unit: "element",
                    selector: "td",
                    tagName: "td",
                  },
                  excerpt: "1,280",
                },
              },
              { x: 40, y: 40 }
            )
          }
        >
          open-native
        </button>
      )
    }

    const { getByText, getByRole } = renderWithProvider(<OpenNativeMenu />)
    fireEvent.click(getByText("open-native"))
    await waitFor(() => {
      expect(getByRole("toolbar", { name: "Selection Actions" })).not.toBeNull()
    })
    expect(getByText("Copy content")).not.toBeNull()
    expect(getByText("Copy content and source")).not.toBeNull()
  })

  it("shows an open-link action for an explicit web URL", async () => {
    const { getByText, getByRole } = renderWithProvider(
      <div>https://example.com/docs</div>
    )

    const textNode = getByText("https://example.com/docs")
    const range = document.createRange()
    range.selectNodeContents(textNode)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    fireEvent.contextMenu(textNode)

    const openLink = await waitFor(() =>
      getByRole("button", { name: "Open link" })
    )
    fireEvent.click(openLink)

    await waitFor(() => {
      expect(platformMocks.openUrl).toHaveBeenCalledWith(
        "https://example.com/docs"
      )
    })
  })

  it("positions toolbar safely within boundaries on mouseUp text selection", async () => {
    const { getByText, getByRole } = renderWithProvider(
      <div style={{ width: 1000, height: 800 }}>Sample text content</div>
    )

    const textNode = getByText("Sample text content")
    const range = document.createRange()
    range.selectNodeContents(textNode)
    // Mock getBoundingClientRect near the right edge of viewport
    vi.spyOn(range, "getBoundingClientRect").mockReturnValue({
      left: 920,
      top: 400,
      right: 980,
      bottom: 420,
      width: 60,
      height: 20,
      x: 920,
      y: 400,
      toJSON: () => {},
    })

    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    fireEvent.mouseUp(textNode, { button: 0 })

    await waitFor(() => {
      const toolbar = getByRole("toolbar", { name: "Selection Actions" })
      expect(toolbar).not.toBeNull()
      const container = (toolbar.closest(".fixed") || toolbar) as HTMLElement
      // Clamped within viewport margin (e.g. left + width <= window.innerWidth - 12)
      const styleLeft = parseInt(container.style.left, 10)
      expect(styleLeft).toBeGreaterThanOrEqual(12)
      expect(styleLeft).toBeLessThanOrEqual(window.innerWidth - 12)
    })
  })

  it("automatically hides floating toolbar when selection is cancelled / collapsed", async () => {
    const { getByText, getByRole, queryByRole } = renderWithProvider(
      <div>Sample text content</div>
    )

    const textNode = getByText("Sample text content")
    const range = document.createRange()
    range.selectNodeContents(textNode)
    vi.spyOn(range, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 100,
      right: 200,
      bottom: 120,
      width: 100,
      height: 20,
      x: 100,
      y: 100,
      toJSON: () => {},
    })

    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)

    fireEvent.mouseUp(textNode, { button: 0 })

    await waitFor(() => {
      expect(getByRole("toolbar", { name: "Selection Actions" })).not.toBeNull()
    })

    // Cancel selection (unselect)
    selection?.removeAllRanges()
    fireEvent(document, new Event("selectionchange"))

    await waitFor(() => {
      expect(queryByRole("toolbar")).toBeNull()
    })
  })

  it("closes the toolbar when the source reports its selection gone after the DOM cleared", async () => {
    const handle: { pointer: ReturnType<typeof usePointer> | null } = {
      pointer: null,
    }
    function PreviewHarness() {
      const pointer = usePointer()
      useEffect(() => {
        handle.pointer = pointer
      }, [pointer])
      return <div>Preview text</div>
    }
    const { getByText, getByRole, queryByRole } = renderWithProvider(
      <PreviewHarness />
    )
    const textNode = getByText("Preview text")
    const range = document.createRange()
    range.selectNodeContents(textNode)
    vi.spyOn(range, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 100,
      right: 200,
      bottom: 120,
      width: 100,
      height: 20,
      x: 100,
      y: 100,
      toJSON: () => {},
    })
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    handle.pointer!.reportSelection({
      excerpt: "Preview text",
      editable: false,
    })
    fireEvent.mouseUp(textNode, { button: 0 })
    await waitFor(() => {
      expect(getByRole("toolbar", { name: "Selection Actions" })).not.toBeNull()
    })

    // iOS 轻点旁边：浏览器清掉选区，预览层下一帧才报告选区没了
    selection?.removeAllRanges()
    fireEvent(document, new Event("selectionchange"))
    // 等浏览器自己的 selectionchange 都派发完，预览层（rAF 合并）才报告
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(getByRole("toolbar", { name: "Selection Actions" })).not.toBeNull()
    handle.pointer!.reportSelection(null)

    await waitFor(() => {
      expect(queryByRole("toolbar")).toBeNull()
    })
  })

  it("clearing a report that is already empty does not re-sync the menu", async () => {
    // 同 file-workspace-panel：按 pointer 依赖、卸载时报 null。菜单一变 pointer 就变，
    // 若每次报 null 都重排菜单（setMenu），会和这里互相触发直到 React 报更新过深。
    const handle: { pointer: ReturnType<typeof usePointer> | null } = {
      pointer: null,
    }
    let renders = 0
    function PanelHarness() {
      const pointer = usePointer()
      useEffect(() => {
        handle.pointer = pointer
        renders += 1
      }, [pointer])
      useEffect(() => () => pointer.reportSelection(null), [pointer])
      return <div>Panel text</div>
    }
    const { getByText, getByRole } = renderWithProvider(<PanelHarness />)
    const textNode = getByText("Panel text")
    const range = document.createRange()
    range.selectNodeContents(textNode)
    vi.spyOn(range, "getBoundingClientRect").mockReturnValue({
      left: 100,
      top: 100,
      right: 200,
      bottom: 120,
      width: 100,
      height: 20,
      x: 100,
      y: 100,
      toJSON: () => {},
    })
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(range)
    handle.pointer!.reportSelection({ excerpt: "Panel text", editable: false })
    fireEvent.mouseUp(textNode, { button: 0 })
    await waitFor(() => {
      expect(getByRole("toolbar", { name: "Selection Actions" })).not.toBeNull()
    })

    // 选区还在时来源报告没了：菜单重排一次，之后不该再循环
    renders = 0
    handle.pointer!.reportSelection(null)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(renders).toBeLessThanOrEqual(2)
    expect(getByRole("toolbar", { name: "Selection Actions" })).not.toBeNull()
  })

  it("keeps floating toolbar open after releasing right-click on custom surface", async () => {
    function TerminalHarness() {
      const pointer = usePointer()
      useEffect(() => {
        pointer.reportSelection({
          excerpt: "echo hello world",
          editable: false,
          source: {
            identity: {
              type: "terminal",
              backendInstanceId: "test",
              terminalId: "term-1",
              pane: { session: "term", window: "term-1", index: 0 },
            },
            excerpt: "echo hello world",
          },
        })
      }, [pointer])
      return <div data-pointer-surface>terminal content</div>
    }

    const { getByText, getByRole, queryByRole } = renderWithProvider(
      <TerminalHarness />
    )

    const surface = document.querySelector("[data-pointer-surface]")!

    // 1. Right click down & contextmenu
    fireEvent.pointerDown(surface, { button: 2 })
    fireEvent.contextMenu(surface)

    await waitFor(() => {
      expect(getByRole("toolbar", { name: "Selection Actions" })).not.toBeNull()
    })
    expect(getByText("Copy content")).not.toBeNull()

    // 2. Releasing right mouse button (pointerUp/mouseUp with button 2) should NOT close the menu
    fireEvent.pointerUp(surface, { button: 2 })
    fireEvent.mouseUp(surface, { button: 2 })

    // Wait 50ms to ensure any delayed sync timer has executed
    await new Promise((resolve) => setTimeout(resolve, 50))

    expect(getByRole("toolbar", { name: "Selection Actions" })).not.toBeNull()

    // 3. Left click outside closes toolbar
    fireEvent.pointerDown(document.body, { button: 0 })
    await waitFor(() => {
      expect(queryByRole("toolbar")).toBeNull()
    })
  })

  describe("selection action slot", () => {
    const pdfSelection: PointerSelection = {
      excerpt: "PDF text",
      editable: false,
      source: {
        identity: { type: "file", path: "/paper.pdf" },
        span: { unit: "page", page: 1 },
        excerpt: "PDF text",
      },
    }

    const highlightAction: PointerSelectionAction = {
      id: "pdf-highlight",
      matches: (selection) => selection.source?.span?.unit === "page",
      label: "Highlight",
      icon: <span aria-hidden>✦</span>,
      panel: ({ backToMenu }) => (
        <div data-testid="highlight-palette">
          <span>Palette</span>
          <button type="button" onClick={backToMenu}>
            Back
          </button>
        </div>
      ),
    }

    function ActionHarness({
      selection,
      action,
    }: {
      selection: PointerSelection
      action: PointerSelectionAction
    }) {
      const pointer = usePointer()
      useEffect(() => {
        const unregister = pointer.registerSelectionAction(action)
        return unregister
      }, [pointer, action])
      useEffect(() => {
        pointer.reportSelection(selection)
      }, [pointer, selection])
      return <div data-pointer-surface>PDF text</div>
    }

    it("shows a registered action button when selection matches", async () => {
      const { getByText, getByRole, queryByText } = renderWithProvider(
        <ActionHarness selection={pdfSelection} action={highlightAction} />
      )

      fireEvent.contextMenu(document.querySelector("[data-pointer-surface]")!)

      await waitFor(() => {
        expect(
          getByRole("toolbar", { name: "Selection Actions" })
        ).not.toBeNull()
      })
      expect(getByText("Highlight")).not.toBeNull()
      expect(queryByText("Open file")).toBeNull()
    })

    it("hides the action button when selection does not match", async () => {
      const plainSelection: PointerSelection = {
        excerpt: "plain",
        editable: false,
        source: null,
      }
      const { queryByText, getByRole } = renderWithProvider(
        <ActionHarness selection={plainSelection} action={highlightAction} />
      )

      fireEvent.contextMenu(document.querySelector("[data-pointer-surface]")!)

      await waitFor(() => {
        expect(
          getByRole("toolbar", { name: "Selection Actions" })
        ).not.toBeNull()
      })
      expect(queryByText("Highlight")).toBeNull()
    })

    it("switches to the action panel and back to the toolbar", async () => {
      const { getByText, getByTestId, queryByTestId } = renderWithProvider(
        <ActionHarness selection={pdfSelection} action={highlightAction} />
      )

      fireEvent.contextMenu(document.querySelector("[data-pointer-surface]")!)
      await waitFor(() => {
        expect(getByText("Highlight")).not.toBeNull()
      })

      // 点击动作按钮 → 切换到面板
      fireEvent.click(getByText("Highlight"))
      await waitFor(() => {
        expect(getByTestId("highlight-palette")).not.toBeNull()
      })

      // backToMenu → 返回主菜单
      fireEvent.click(getByText("Back"))
      await waitFor(() => {
        expect(queryByTestId("highlight-palette")).toBeNull()
      })
      expect(getByText("Highlight")).not.toBeNull()
    })

    it("displays translation result directly under the capsule toolbar and allows toggling", async () => {
      const { getByText, queryByText } = renderWithProvider(
        <ActionHarness selection={pdfSelection} action={highlightAction} />
      )

      fireEvent.contextMenu(document.querySelector("[data-pointer-surface]")!)
      await waitFor(() => {
        expect(getByText("Translate")).not.toBeNull()
      })

      // 点击 Translate -> 工具栏保持可见，下方展开插件结果面板
      fireEvent.click(getByText("Translate"))
      await waitFor(() => {
        expect(getByText("translated text")).not.toBeNull()
        expect(getByText("Copy")).not.toBeNull()
        expect(getByText("Mock Engine")).not.toBeNull()
      })
      // 工具栏上的其他胶囊按钮依然可用
      expect(getByText("Copy content")).not.toBeNull()
      expect(getByText("Highlight")).not.toBeNull()

      // 再次点击 Translate -> 收起翻译面板
      fireEvent.click(getByText("Translate"))
      await waitFor(() => {
        expect(queryByText("translated text")).toBeNull()
      })
    })

    it("seamlessly switches between Translate panel and Highlight palette directly from toolbar", async () => {
      const { getByText, getByTestId, queryByTestId, queryByText } =
        renderWithProvider(
          <ActionHarness selection={pdfSelection} action={highlightAction} />
        )

      fireEvent.contextMenu(document.querySelector("[data-pointer-surface]")!)
      await waitFor(() => {
        expect(getByText("Translate")).not.toBeNull()
        expect(getByText("Highlight")).not.toBeNull()
      })

      // 1. 展开翻译
      fireEvent.click(getByText("Translate"))
      await waitFor(() => {
        expect(getByText("translated text")).not.toBeNull()
      })

      // 2. 直接点击高亮 -> 切换到底部高亮调色板，无需返回
      fireEvent.click(getByText("Highlight"))
      await waitFor(() => {
        expect(queryByText("translated text")).toBeNull()
        expect(getByTestId("highlight-palette")).not.toBeNull()
      })

      // 3. 直接在工具栏点击“复制内容” -> 执行并关闭菜单
      fireEvent.click(getByText("Copy content"))
      await waitFor(() => {
        expect(queryByTestId("highlight-palette")).toBeNull()
      })
    })

    it("closes the capsule toolbar and open panel when left clicking outside", async () => {
      const { getByText, queryByRole, getByRole } = renderWithProvider(
        <ActionHarness selection={pdfSelection} action={highlightAction} />
      )

      fireEvent.contextMenu(document.querySelector("[data-pointer-surface]")!)
      await waitFor(() => {
        expect(getByText("Translate")).not.toBeNull()
      })

      // 展开翻译面板
      fireEvent.click(getByText("Translate"))
      await waitFor(() => {
        expect(
          getByRole("region", { name: "Selection Actions and Details" })
        ).not.toBeNull()
      })

      // 左键点击周围空白区域（document.body）
      fireEvent.pointerDown(document.body, { button: 0 })
      await waitFor(() => {
        expect(queryByRole("toolbar")).toBeNull()
        expect(
          queryByRole("region", { name: "Selection Actions and Details" })
        ).toBeNull()
      })
    })
  })

  describe("data-pointer-mode surface policy", () => {
    function selectElementText(node: HTMLElement) {
      const range = document.createRange()
      range.selectNodeContents(node)
      vi.spyOn(range, "getBoundingClientRect").mockReturnValue({
        left: 100,
        top: 100,
        right: 240,
        bottom: 120,
        width: 140,
        height: 20,
        x: 100,
        y: 100,
        toJSON: () => {},
      })
      const selection = window.getSelection()
      selection?.removeAllRanges()
      selection?.addRange(range)
    }

    it("resolves pointer mode across reading, browser, editor, terminal, and editable inputs", () => {
      const reading = document.createElement("div")
      reading.setAttribute("data-pointer-mode", "reading")
      const readingInput = document.createElement("input")
      reading.appendChild(readingInput)

      const browser = document.createElement("div")
      browser.setAttribute("data-pointer-mode", "browser")

      const editor = document.createElement("div")
      editor.setAttribute("data-pointer-mode", "editor")

      const terminal = document.createElement("div")
      terminal.setAttribute("data-pointer-mode", "terminal")
      const xtermHelper = document.createElement("textarea")
      terminal.appendChild(xtermHelper)

      const plain = document.createElement("div")

      expect(resolvePointerMode(plain)).toBe("reading")
      expect(resolvePointerMode(reading)).toBe("reading")
      expect(resolvePointerMode(readingInput)).toBe("editor")
      expect(resolvePointerMode(browser)).toBe("browser")
      expect(resolvePointerMode(editor)).toBe("editor")
      expect(resolvePointerMode(terminal)).toBe("terminal")
      expect(resolvePointerMode(xtermHelper)).toBe("terminal")
    })

    it("still auto-opens floating toolbar on left-drag selection in reading mode", async () => {
      const { getByText, getByRole } = renderWithProvider(
        <div data-pointer-mode="reading">
          <span>Reading excerpt</span>
        </div>
      )

      const textNode = getByText("Reading excerpt")
      selectElementText(textNode)
      fireEvent.mouseUp(textNode, { button: 0 })

      await waitFor(() => {
        expect(
          getByRole("toolbar", { name: "Selection Actions" })
        ).not.toBeNull()
      })
    })

    it("suppresses auto floating toolbar on left-drag selection in editor and terminal modes", async () => {
      const { getByText, queryByRole } = renderWithProvider(
        <>
          <div data-pointer-mode="editor">
            <span>const answer = 42</span>
          </div>
          <div data-pointer-mode="terminal" data-pointer-surface="">
            <span>npm run test</span>
          </div>
        </>
      )

      const editorNode = getByText("const answer = 42")
      selectElementText(editorNode)
      fireEvent.mouseUp(editorNode, { button: 0 })
      fireEvent(document, new Event("selectionchange"))
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(queryByRole("toolbar")).toBeNull()

      const terminalNode = getByText("npm run test")
      selectElementText(terminalNode)
      fireEvent.mouseUp(terminalNode, { button: 0 })
      fireEvent(document, new Event("selectionchange"))
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(queryByRole("toolbar")).toBeNull()
    })

    it("opens unified menu on right-click with selection in editor and plain terminal modes", async () => {
      function SurfacesHarness() {
        const pointer = usePointer()
        useEffect(() => {
          pointer.reportSelection({
            excerpt: "git status",
            editable: false,
            source: {
              identity: {
                type: "terminal",
                backendInstanceId: "test",
                terminalId: "term-1",
                pane: { session: "term", window: "term-1", index: 0 },
              },
              excerpt: "git status",
            },
          })
        }, [pointer])
        return (
          <>
            <div data-pointer-mode="editor">
              <span>let value = 1</span>
            </div>
            <div data-pointer-mode="terminal" data-pointer-surface="">
              <span>git status</span>
            </div>
          </>
        )
      }

      const { getByText, getByRole, queryByRole } = renderWithProvider(
        <SurfacesHarness />
      )

      // 1. editor 有选区右键弹统一菜单
      const editorNode = getByText("let value = 1")
      selectElementText(editorNode)
      fireEvent.contextMenu(editorNode)
      await waitFor(() => {
        expect(
          getByRole("toolbar", { name: "Selection Actions" })
        ).not.toBeNull()
      })
      fireEvent.keyDown(window, { key: "Escape" })
      await waitFor(() => {
        expect(queryByRole("toolbar")).toBeNull()
      })

      // 2. 普通终端有选区右键弹统一菜单
      const terminalNode = getByText("git status")
      fireEvent.contextMenu(terminalNode)
      await waitFor(() => {
        expect(
          getByRole("toolbar", { name: "Selection Actions" })
        ).not.toBeNull()
      })
      expect(getByText("Copy content and source")).not.toBeNull()
    })

    it("passes plain right-click through in mouse-tracking terminal and opens menu on Shift+right-click", async () => {
      function TrackingTerminalHarness() {
        const pointer = usePointer()
        useEffect(() => {
          pointer.reportSelection({
            excerpt: "vim buffer line",
            editable: false,
            source: {
              identity: {
                type: "terminal",
                backendInstanceId: "test",
                terminalId: "term-tui",
                pane: { session: "term", window: "term-tui", index: 0 },
              },
              excerpt: "vim buffer line",
            },
          })
        }, [pointer])
        return (
          <div
            data-pointer-mode="terminal"
            data-pointer-surface=""
            data-terminal-mouse-tracking="true"
          >
            <span>vim buffer line</span>
          </div>
        )
      }

      const { getByText, getByRole, queryByRole } = renderWithProvider(
        <TrackingTerminalHarness />
      )

      const terminalNode = getByText("vim buffer line")

      // 1. mouseTracking 模式下普通右键放行，不拦截也不弹宿主菜单
      const plainEvent = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        shiftKey: false,
      })
      fireEvent(terminalNode, plainEvent)
      expect(plainEvent.defaultPrevented).toBe(false)
      expect(queryByRole("toolbar")).toBeNull()

      // 2. mouseTracking 模式下 Shift + 右键拦截并弹统一宿主菜单
      const shiftEvent = new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        shiftKey: true,
      })
      fireEvent(terminalNode, shiftEvent)
      expect(shiftEvent.defaultPrevented).toBe(true)
      await waitFor(() => {
        expect(
          getByRole("toolbar", { name: "Selection Actions" })
        ).not.toBeNull()
      })
      expect(getByText("Copy content")).not.toBeNull()
    })
  })

  describe("browser mode bridge & extraActions", () => {
    it("opens browser selection pill with native occluder and closes via closeMenu()", async () => {
      function BrowserSelectionHarness() {
        const pointer = usePointer()
        return (
          <>
            <button
              type="button"
              onClick={() =>
                pointer.showMenu(
                  {
                    excerpt: "Browser selected sentence",
                    editable: false,
                    source: {
                      identity: {
                        type: "url",
                        url: "https://example.com/article",
                        title: "Example Article",
                      },
                      excerpt: "Browser selected sentence",
                    },
                  },
                  { x: 240, y: 180 },
                  { mode: "browser", minTop: 48 }
                )
              }
            >
              trigger-browser-selection
            </button>
            <button type="button" onClick={() => pointer.closeMenu()}>
              close-browser-selection
            </button>
          </>
        )
      }

      const { getByText, getByRole, queryByRole } = renderWithProvider(
        <BrowserSelectionHarness />
      )

      fireEvent.click(getByText("trigger-browser-selection"))
      await waitFor(() => {
        expect(
          getByRole("toolbar", { name: "Selection Actions" })
        ).not.toBeNull()
      })

      const toolbar = getByRole("toolbar", { name: "Selection Actions" })
      expect(toolbar.closest("[data-native-occluder]")).not.toBeNull()
      expect(getByText("Copy content")).not.toBeNull()
      expect(getByText("Copy content and source")).not.toBeNull()
      expect(getByText("Translate")).not.toBeNull()

      fireEvent.click(getByText("close-browser-selection"))
      await waitFor(() => {
        expect(queryByRole("toolbar")).toBeNull()
      })
    })

    it("renders browser context menu extraActions without copy buttons when selection is empty", async () => {
      const onBack = vi.fn()
      const onForward = vi.fn()
      const onReload = vi.fn()
      const onInspect = vi.fn()

      function BrowserContextHarness() {
        const pointer = usePointer()
        return (
          <button
            type="button"
            onClick={() =>
              pointer.showMenu(
                { excerpt: "", editable: false, source: null },
                { x: 320, y: 240 },
                {
                  mode: "browser",
                  extraActions: [
                    { id: "back", label: "Back", onSelect: onBack },
                    {
                      id: "forward",
                      label: "Forward",
                      disabled: true,
                      onSelect: onForward,
                    },
                    { id: "reload", label: "Reload", onSelect: onReload },
                    {
                      id: "inspect",
                      label: "Inspect element",
                      onSelect: onInspect,
                    },
                  ],
                }
              )
            }
          >
            open-browser-context
          </button>
        )
      }

      const { getByText, getByRole, queryByText, queryByRole } =
        renderWithProvider(<BrowserContextHarness />)

      fireEvent.click(getByText("open-browser-context"))
      await waitFor(() => {
        expect(
          getByRole("toolbar", { name: "Selection Actions" })
        ).not.toBeNull()
      })

      expect(queryByText("Copy content")).toBeNull()
      expect(queryByText("Translate")).toBeNull()
      expect(getByText("Back")).not.toBeNull()
      expect(getByText("Reload")).not.toBeNull()

      // 禁用项不触发回调也不关闭菜单
      fireEvent.click(getByRole("button", { name: "Forward" }))
      expect(onForward).not.toHaveBeenCalled()
      expect(getByRole("toolbar", { name: "Selection Actions" })).not.toBeNull()

      // 点击有效项触发回调并关闭菜单
      fireEvent.click(getByRole("button", { name: "Inspect element" }))
      expect(onInspect).toHaveBeenCalledTimes(1)
      await waitFor(() => {
        expect(queryByRole("toolbar")).toBeNull()
      })
    })

    it("combines selection actions and browser link extraActions in one unified pill", async () => {
      const onOpenInNewTab = vi.fn()
      const onCopyLink = vi.fn()

      function BrowserLinkSelectionHarness() {
        const pointer = usePointer()
        return (
          <button
            type="button"
            onClick={() =>
              pointer.showMenu(
                {
                  excerpt: "Read docs",
                  editable: false,
                  source: {
                    identity: { type: "url", url: "https://example.com" },
                    excerpt: "Read docs",
                  },
                },
                { x: 200, y: 200 },
                {
                  mode: "browser",
                  extraActions: [
                    {
                      id: "open-tab",
                      label: "Open in new tab",
                      onSelect: onOpenInNewTab,
                    },
                    {
                      id: "copy-link",
                      label: "Copy link",
                      onSelect: onCopyLink,
                    },
                  ],
                }
              )
            }
          >
            open-link-selection
          </button>
        )
      }

      const { getByText, getByRole } = renderWithProvider(
        <BrowserLinkSelectionHarness />
      )

      fireEvent.click(getByText("open-link-selection"))
      await waitFor(() => {
        expect(
          getByRole("toolbar", { name: "Selection Actions" })
        ).not.toBeNull()
      })

      expect(getByText("Copy content")).not.toBeNull()
      expect(getByText("Copy content and source")).not.toBeNull()
      expect(getByText("Translate")).not.toBeNull()
      expect(getByText("Open in new tab")).not.toBeNull()
      expect(getByText("Copy link")).not.toBeNull()

      fireEvent.click(getByRole("button", { name: "Open in new tab" }))
      expect(onOpenInNewTab).toHaveBeenCalledTimes(1)
    })
  })
})
