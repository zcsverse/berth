import { NextIntlClientProvider } from "next-intl"
import en from "@/i18n/messages/en.json"
import { act, render as testingRender, screen } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { AuxPanel } from "@/components/layout/aux-panel/aux-panel"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"

const folder = vi.hoisted(() => ({ id: 1 }))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: { id: folder.id } }),
}))

const selectTerminal = (id: string | null) =>
  useWorkspaceLayoutStore.setState((state) => ({
    activeTabByPane: {
      ...state.activeTabByPane,
      conversation: id ? { kind: "primary", id } : null,
    },
  }))

vi.mock("@/components/tabs/tab-bar", () => ({
  TabBar: ({
    leadingTabs,
    afterTabs,
    trailing,
  }: {
    leadingTabs?: (menu: React.ReactNode) => React.ReactNode
    afterTabs?: React.ReactNode
    trailing?: React.ReactNode
  }) => (
    <div data-testid="mock-tab-bar">
      TabBar
      <div data-testid="leading">{leadingTabs?.(null)}</div>
      <div data-testid="after-tabs">{afterTabs}</div>
      {trailing}
    </div>
  ),
}))
vi.mock("@/components/layout/sidebar/agent-launch", () => ({
  AgentLaunchMenu: () => <button aria-label="launch" />,
}))

vi.mock("@/components/workspace/workspace-pane-content", () => ({
  WorkspacePaneContent: ({ pane }: { pane: string }) => (
    <div data-testid="mock-pane-content">{pane}</div>
  ),
}))

vi.mock("@/components/workspace/workspace-pane-drop-area", () => ({
  WorkspacePaneDropArea: ({ children }: { children: React.ReactNode }) =>
    children,
}))

// 远程浏览器同样带宿主 shim：isDesktop 为真，靠 isRemoteBrowser 区分
const env = vi.hoisted(() => ({ mobile: false, remote: false }))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => env.mobile }))
vi.mock("@/lib/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/transport")>()),
  isDesktop: () => true,
  isRemoteBrowser: () => env.remote,
}))
vi.mock("@/hooks/use-is-active-chat-mode", () => ({
  useIsActiveChatMode: () => false,
}))
vi.mock("@/hooks/use-platform", () => ({
  usePlatform: () => ({ isWindows: false, isLinux: false, isMac: true }),
}))
vi.mock("@/hooks/use-appearance", () => ({
  useZoomLevel: () => ({ zoomLevel: 100, setZoomLevel: () => {} }),
}))

const render = (element: React.ReactNode) =>
  testingRender(element, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="en" messages={en}>
        {children}
      </NextIntlClientProvider>
    ),
  })

describe("AuxPanel", () => {
  beforeEach(() => {
    env.mobile = false
    env.remote = false
    folder.id = 1
    useAppUiStore.setState({ auxPanelOpen: true })
    selectTerminal(null)
  })

  it("renders TabBar and the conversation tab group content when open", () => {
    render(<AuxPanel />)
    expect(screen.getByTestId("mock-tab-bar")).toBeInTheDocument()
    expect(screen.getByTestId("mock-pane-content")).toHaveTextContent(
      "conversation"
    )
  })

  it("手机浏览器没有标题栏：侧栏与辅助面板开关在面板 tab 栏两端", () => {
    env.mobile = true
    env.remote = true
    render(<AuxPanel />)
    expect(screen.getByLabelText(/Sidebar$/)).toBeInTheDocument()
    expect(screen.getByLabelText("Toggle Auxiliary Panel")).toBeInTheDocument()
  })

  it("桌面窄窗口保留标题栏：面板 tab 栏不重复放开关", () => {
    env.mobile = true
    env.remote = false
    render(<AuxPanel />)
    expect(screen.queryByLabelText("Toggle Auxiliary Panel")).toBeNull()
  })

  it("启动入口（+）跟在最后一个 tab 后面，不挤在条首", () => {
    render(<AuxPanel />)
    expect(
      screen.getByTestId("after-tabs").contains(screen.getByLabelText("launch"))
    ).toBe(true)
    expect(
      screen.getByTestId("leading").querySelector("[aria-label=launch]")
    ).toBeNull()
  })

  it("占满中间且侧栏收起时，tab 栏左侧给 macOS 红绿灯让位", () => {
    const leftReserve = () =>
      screen.getByTestId("mock-tab-bar").parentElement!.previousElementSibling
    useAppUiStore.setState({ sidebarOpen: false })
    const { rerender } = render(<AuxPanel fillsCenter />)
    expect(leftReserve()).toHaveStyle({ width: "28px" })
    act(() => useAppUiStore.setState({ sidebarOpen: true }))
    expect(leftReserve()).toBeNull()
    act(() => useAppUiStore.setState({ sidebarOpen: false }))
    rerender(<AuxPanel />)
    expect(leftReserve()).toBeNull()
  })

  it("returns null when closed and not forced via present", () => {
    useAppUiStore.setState({ auxPanelOpen: false })
    const { container } = render(<AuxPanel />)
    expect(container).toBeEmptyDOMElement()
  })

  it("renders when closed if present=true during collapse animation", () => {
    useAppUiStore.setState({ auxPanelOpen: false })
    render(<AuxPanel present={true} />)
    expect(screen.getByTestId("mock-tab-bar")).toBeInTheDocument()
    expect(screen.getByTestId("mock-pane-content")).toBeInTheDocument()
  })

  it("stays mounted but inert after closing so terminals keep their state", () => {
    const { rerender, container } = render(<AuxPanel present={true} />)
    act(() => useAppUiStore.setState({ auxPanelOpen: false }))
    rerender(<AuxPanel present={false} />)
    expect(screen.getByTestId("mock-pane-content")).toBeInTheDocument()
    expect(container.querySelector("aside")).toHaveAttribute("inert")
  })

  it("switches to a newly selected terminal without updating another panel during render", () => {
    const errors = vi.spyOn(console, "error")
    try {
      render(
        <>
          <AuxPanel />
          <AuxPanel />
        </>
      )
      act(() => selectTerminal("terminal-1"))
      expect(errors.mock.calls.flat().join(" ")).not.toContain(
        "Cannot update a component"
      )
    } finally {
      errors.mockRestore()
    }
  })
})
