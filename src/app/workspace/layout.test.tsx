import { act, fireEvent, render, screen } from "@testing-library/react"
import { useEffect, type ReactNode } from "react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { FileWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"

const mocks = vi.hoisted(() => ({
  mounted: vi.fn(),
  nothing: () => null,
  mobile: false,
  through: ({ children }: { children?: ReactNode }) => children,
}))

vi.mock("@/components/layout/aux-panel/aux-panel", () => ({
  AuxPanel: function AuxPanel({ fillsCenter }: { fillsCenter?: boolean }) {
    useEffect(() => mocks.mounted(), [])
    return <div data-testid="aux" data-fills={String(fillsCenter)} />
  },
}))
vi.mock("@/components/layout/chrome/folder-title-bar", () => ({
  FolderTitleBar: mocks.nothing,
  useInlineMobileChrome: () => false,
}))
vi.mock("@/components/layout/sidebar/sidebar", () => ({
  Sidebar: mocks.nothing,
}))
vi.mock("@/components/layout/status-bar/status-bar", () => ({
  StatusBar: mocks.nothing,
}))
vi.mock("@/contexts/app-workspace-context", () => ({
  AppWorkspaceProvider: mocks.through,
}))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: null }),
}))
vi.mock("@/components/runtime/app-ui-runtime", () => ({
  AppUiRuntime: mocks.nothing,
}))
vi.mock("@/contexts/tab-context", () => ({ TabProvider: mocks.through }))
vi.mock("@/pointer", () => ({ PointerProvider: mocks.through }))
vi.mock("@/components/devices/devices", () => ({
  DevicesProvider: mocks.through,
}))
vi.mock("@/contexts/git-credential-context", () => ({
  GitCredentialProvider: mocks.through,
}))
vi.mock("@/components/runtime/workspace-runtime-host", () => ({
  WorkspaceRuntimeHost: mocks.nothing,
}))
vi.mock("@/components/providers/update-provider", () => ({
  UpdateProvider: mocks.through,
}))
vi.mock("@/hooks/use-appearance", () => ({
  useZoomLevel: () => ({ zoomLevel: 100 }),
  useWorkspaceBackground: () => ({ workspaceBgFillMode: "cover" }),
}))
vi.mock("@/hooks/workspace/file-tree-pane-drop", () => ({
  useOsFileDropToTerminals: mocks.nothing,
}))
vi.mock("@/components/workspace/workspace-pane-content", () => ({
  WorkspacePaneContent: mocks.nothing,
}))
vi.mock("@/components/workspace/workspace-pane-drop-area", () => ({
  WorkspacePaneDropArea: mocks.through,
}))
vi.mock("@/components/tabs/workspace-tab-strip", () => ({
  WorkspaceTabStrip: mocks.nothing,
}))
vi.mock("@/components/files/file-workspace-tab-bar", () => ({
  FileWorkspaceTabBar: () => <div data-testid="files-strip" />,
}))
vi.mock("@/components/layout/sidebar/activity-bar", () => ({
  ActivityBar: mocks.nothing,
  useSettingsViewSync: mocks.nothing,
}))
vi.mock("@/components/layout/chrome/right-edge-chrome", () => ({
  RightEdgeChrome: mocks.nothing,
}))
vi.mock("@/components/layout/commands/command-controller", () => ({
  WorkspaceCommandController: mocks.nothing,
}))
vi.mock("@/components/layout/chrome/window-controls", () => ({
  WindowControls: mocks.nothing,
}))
vi.mock("@/components/files/external-conflict-dialog", () => ({
  ExternalConflictDialog: mocks.nothing,
}))
vi.mock("@/components/workspace/deep-link-bootstrap", () => ({
  DeepLinkBootstrap: mocks.nothing,
}))
vi.mock("@/components/workspace/workspace-open-folder-listener", () => ({
  WorkspaceOpenFolderListener: mocks.nothing,
}))
vi.mock("@/components/workspace/workspace-open-file-listener", () => ({
  WorkspaceOpenFileListener: mocks.nothing,
}))
vi.mock("@/components/workspace/reading-area-responder", () => ({
  ReadingAreaResponder: mocks.nothing,
}))
vi.mock("@/components/experts/group-permission-alerts", () => ({
  GroupPermissionAlerts: mocks.nothing,
}))
vi.mock("@/components/ai-elements/heavy-plugins-warmup", () => ({
  HeavyPluginsWarmup: mocks.nothing,
}))
vi.mock("@/components/browser/browser-guest-layer", () => ({
  BrowserGuestLayer: mocks.nothing,
}))
vi.mock("@/contexts/settings-workspace-context", () => ({
  useSettingsWorkspace: () => ({ isActive: false }),
}))
vi.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mocks.mobile }))

import WorkspaceLayout from "./layout"

const WIDTH = 1400
const file = {
  id: "file:a",
  kind: "file",
  title: "a.ts",
  lifetime: "global",
  folderId: null,
  path: "/p/a.ts",
} as FileWorkspaceTab

/** 侧栏 / 中间 / 终端面板三栏的像素宽。 */
const widths = () => {
  const tracks = document
    .getElementById("folder-shell-group")!
    .style.getPropertyValue("--split-grid-template")
    .split(" ")
    .map(parseFloat)
  return [tracks[0], tracks[2], tracks[4]].map(Math.round)
}
const openFiles = (tabs: FileWorkspaceTab[]) =>
  act(() => useWorkspaceFileStore.setState({ fileTabs: tabs }))
beforeEach(() => {
  mocks.mounted.mockClear()
  mocks.mobile = false
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(WIDTH)
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 0, WIDTH, 800)
  )
  useWorkspaceLayoutStore.getState().reset()
  useWorkspaceFileStore.setState({ fileTabs: [] })
  useAppUiStore.setState({
    sidebarOpen: true,
    sidebarRestored: true,
    sidebarWidth: 300,
    auxPanelOpen: true,
    auxPanelRestored: true,
    auxPanelWidth: 500,
  })
})
afterEach(() => vi.restoreAllMocks())

it("中间没有 tab 时终端面板占满，点开文件后回到原宽度，终端不重建", () => {
  render(<WorkspaceLayout />)
  expect(widths()).toEqual([300, 0, 1099])
  expect(screen.getByTestId("aux").dataset.fills).toBe("true")

  openFiles([file])
  expect(widths()).toEqual([300, 599, 499])
  expect(screen.getByTestId("aux").dataset.fills).toBe("false")

  openFiles([])
  expect(widths()).toEqual([300, 0, 1099])
  expect(useAppUiStore.getState().auxPanelWidth).toBe(500)
  expect(mocks.mounted).toHaveBeenCalledTimes(1)
})

it("占满时侧栏仍能调宽，不改记住的终端面板宽度", () => {
  render(<WorkspaceLayout />)
  const handle = document.querySelector<HTMLElement>('[role="separator"]')!
  fireEvent.keyDown(handle, { key: "ArrowRight" })
  expect(widths()).toEqual([316, 0, 1083])
  expect(useAppUiStore.getState().sidebarWidth).toBeCloseTo(316, 0)
  expect(useAppUiStore.getState().auxPanelWidth).toBe(500)
})

it("终端也收起、或设置 tab 还开着时，中间留着", () => {
  render(<WorkspaceLayout />)
  act(() => useAppUiStore.setState({ auxPanelOpen: false }))
  expect(widths()).toEqual([300, 1099, 0])
  expect(screen.getByTestId("files-strip").closest("[inert]")).toBeNull()

  act(() => {
    useAppUiStore.setState({ auxPanelOpen: true })
    useWorkspaceLayoutStore.getState().openGlobalTab("settings")
    useWorkspaceLayoutStore.getState().leaveGlobalTab()
  })
  expect(widths()).toEqual([300, 599, 499])
})

it("手机上开关侧栏只隐藏终端面板，终端不重建", () => {
  mocks.mobile = true
  useAppUiStore.setState({ sidebarOpen: false })
  render(<WorkspaceLayout />)
  const panel = screen.getByTestId("aux").parentElement!
  expect(panel).not.toHaveClass("invisible")

  // 侧栏与终端面板互斥：开侧栏时面板关闭
  act(() => useAppUiStore.setState({ sidebarOpen: true, auxPanelOpen: false }))
  expect(screen.getByTestId("aux").parentElement).toBe(panel)
  expect(panel).toHaveClass("invisible")

  act(() => useAppUiStore.setState({ sidebarOpen: false, auxPanelOpen: true }))
  expect(panel).not.toHaveClass("invisible")
  expect(mocks.mounted).toHaveBeenCalledTimes(1)
})
