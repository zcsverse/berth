import { beforeEach, describe, expect, it } from "vitest"
import {
  APP_UI_DEFAULTS,
  useAppUiStore,
  type AlertAction,
} from "@/stores/app-ui-store"

beforeEach(() => {
  useAppUiStore.getState().resetAppUi()
})

describe("app UI store", () => {
  it("keeps alert, task, and search actions in one owner", () => {
    const { pushAlert, addTask, updateTask, requestSearchFocus } =
      useAppUiStore.getState()
    const action: AlertAction = {
      label: "Retry",
      kind: "open_url",
      payload: "{}",
    }

    const alertId = pushAlert("error", "Connection failed", "Details", [action])
    addTask("task-1", "Working")
    updateTask("task-1", { status: "running", progress: 25 })
    requestSearchFocus()

    const state = useAppUiStore.getState()
    expect(state.alerts[0]).toMatchObject({
      id: alertId,
      level: "error",
      message: "Connection failed",
      actions: [action],
    })
    expect(state.tasks).toEqual([
      { id: "task-1", label: "Working", status: "running", progress: 25 },
    ])
    expect(state.focusRequest).toBe(1)

    updateTask("task-1", { status: "completed" })
    expect(useAppUiStore.getState().tasks).toEqual([])
  })

  it("hydrates persisted panels with clamping and mobile defaults", () => {
    const state = useAppUiStore.getState()
    state.hydrateSidebar({ isOpen: false, width: 10 })
    state.setAuxPanelMinWidth(260)
    state.setMobileLayout(true)
    state.hydrateAuxPanel({ isOpen: true, width: 9999 })

    const hydrated = useAppUiStore.getState()
    expect(hydrated.sidebarOpen).toBe(false)
    expect(hydrated.sidebarWidth).toBe(APP_UI_DEFAULTS.sidebarMinWidth)
    expect(hydrated.sidebarRestored).toBe(true)
    expect(hydrated.auxPanelOpen).toBe(false)
    expect(hydrated.auxPanelWidth).toBe(APP_UI_DEFAULTS.auxPanelMaxWidth)
    expect(hydrated.auxPanelMinWidth).toBe(260)
    expect(hydrated.auxPanelRestored).toBe(true)
    // 手机上收起的只是抽屉，桌面的开关记着。
    expect(hydrated.desktopPanels.auxPanelOpen).toBe(true)
  })

  it("narrowing to mobile closes both panels and widening restores them", () => {
    const state = useAppUiStore.getState()
    state.hydrateSidebar({ isOpen: true, width: 240 })
    state.hydrateAuxPanel({ isOpen: true, width: 480 })

    state.setMobileLayout(true)
    let ui = useAppUiStore.getState()
    expect([ui.sidebarOpen, ui.auxPanelOpen]).toEqual([false, false])

    // 手机上后打开的留下，不管从哪个入口打开。
    ui.toggleSidebar()
    useAppUiStore.getState().setAuxPanelOpen(true)
    ui = useAppUiStore.getState()
    expect([ui.sidebarOpen, ui.auxPanelOpen]).toEqual([false, true])
    ui.revealInFileTree("/a")
    ui = useAppUiStore.getState()
    expect([ui.sidebarOpen, ui.auxPanelOpen]).toEqual([true, false])

    ui.setMobileLayout(false)
    ui = useAppUiStore.getState()
    expect([ui.sidebarOpen, ui.auxPanelOpen]).toEqual([true, true])
  })

  it("closing the mobile sidebar brings back the aux panel it displaced", () => {
    const state = useAppUiStore.getState()
    state.setMobileLayout(true)
    state.setAuxPanelOpen(true)

    useAppUiStore.getState().toggleSidebar()
    let ui = useAppUiStore.getState()
    expect([ui.sidebarOpen, ui.auxPanelOpen]).toEqual([true, false])
    ui.toggleSidebar()
    ui = useAppUiStore.getState()
    expect([ui.sidebarOpen, ui.auxPanelOpen]).toEqual([false, true])

    // 从侧栏打开主区内容：去主区，不回辅助面板。
    ui.toggleSidebar()
    useAppUiStore.getState().revealMainArea()
    ui = useAppUiStore.getState()
    expect([ui.sidebarOpen, ui.auxPanelOpen]).toEqual([false, false])
    ui.toggleSidebar()
    useAppUiStore.getState().toggleSidebar()
    ui = useAppUiStore.getState()
    expect([ui.sidebarOpen, ui.auxPanelOpen]).toEqual([false, false])
  })

  it("resets pending reveals and all UI state explicitly", () => {
    const state = useAppUiStore.getState()
    state.revealInFileTree("src/app/page.tsx")
    state.addTask("task-1", "Working")
    state.setAuxPanelOpen(true)
    state.resetAppUi()

    const reset = useAppUiStore.getState()
    expect(reset.pendingRevealPath).toBeNull()
    expect(reset.tasks).toEqual([])
    expect(reset.auxPanelOpen).toBe(APP_UI_DEFAULTS.auxPanelOpen)
    expect(reset.auxPanelMinWidth).toBe(APP_UI_DEFAULTS.auxPanelMinWidth)
  })
})
