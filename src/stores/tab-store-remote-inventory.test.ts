import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { PrimaryTab, TerminalDescriptor } from "@/lib/types"

const refreshTerminalInventory = vi.fn(async () => [] as TerminalDescriptor[])
vi.mock("@/lib/terminal/terminal-inventory-query", () => ({
  refreshTerminalInventory: () => refreshTerminalInventory(),
  getTerminalInventoryQueryState: () => ({ authoritativeDevices: [] }),
}))

const api = vi.hoisted(() => ({
  listPrimaryTabs: vi.fn(),
  savePrimaryTabs: vi.fn(),
}))
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  ...api,
}))

const { resetTabStore, useTabStore } = await import("./tab-store")
const { deviceFolderId, deviceTerminalId } =
  await import("@/lib/transport/device")

function descriptor(terminalId: string): TerminalDescriptor {
  return {
    terminalId,
    backendInstanceId: "backend",
    folderId: 1,
    title: terminalId,
    initialCwd: "/repo",
    shell: "/bin/bash",
    status: "running",
  } as TerminalDescriptor
}

function remoteTerminal(
  terminalId: string,
  overrides: Partial<PrimaryTab> = {}
): PrimaryTab {
  return {
    kind: "terminal",
    id: `terminal:${terminalId}`,
    terminalId,
    backendInstanceId: "backend",
    folderId: 1,
    title: terminalId,
    initialCwd: "/repo",
    shell: "/bin/bash",
    detachedFolderLabel: null,
    detachedFolderPath: null,
    isPinned: false,
    ...overrides,
  } as PrimaryTab
}

beforeEach(() => {
  resetTabStore()
  refreshTerminalInventory.mockClear()
  useTabStore.setState({ tabsHydrated: true })
  useTabStore.getState().applyTerminalInventory([descriptor("a")])
})

afterEach(() => resetTabStore())

// 两个客户端（桌面窗口 + 远程浏览器）各按自己的旧 inventory 回写会无限互相保存。
describe("remote primary-tabs change vs local terminal inventory", () => {
  it("re-reads the inventory when the other client sees different terminals", async () => {
    useTabStore.getState().handleTabsChanged({
      version: 1,
      origin: "other-client",
      tabs: [remoteTerminal("a"), remoteTerminal("b")],
    })
    await vi.waitFor(() =>
      expect(refreshTerminalInventory).toHaveBeenCalledOnce()
    )
  })

  it("does not re-read when both sides agree", () => {
    useTabStore.getState().handleTabsChanged({
      version: 1,
      origin: "other-client",
      tabs: [remoteTerminal("a")],
    })
    expect(refreshTerminalInventory).not.toHaveBeenCalled()
  })
})

// 对方设备的终端 tab：清单不作准（离线 / 没取到）时保留，作准后按清单核对；没有项目的照常保存。
describe("device terminal tabs", () => {
  const free = deviceTerminalId(3, "t-free")
  const inProject = deviceTerminalId(3, "t-proj")

  beforeEach(() => {
    resetTabStore()
    api.savePrimaryTabs.mockReset()
    api.savePrimaryTabs.mockImplementation(async () => ({
      accepted: true,
      version: 2,
      tabs: [],
    }))
    api.listPrimaryTabs.mockResolvedValue({
      version: 1,
      items: [
        remoteTerminal("a"),
        remoteTerminal("gone"),
        remoteTerminal(free, { folderId: null }),
      ],
    })
  })

  it("keeps them through hydrate while the device is not authoritative, and saves folderless ones", async () => {
    vi.useFakeTimers()
    try {
      useTabStore.getState().applyTerminalInventory([descriptor("a")], [])
      useTabStore.getState().hydrate()
      await vi.waitFor(() =>
        expect(useTabStore.getState().tabsHydrated).toBe(true)
      )
      // 对方项目里的终端（负 folderId）只在内存里，不存。
      useTabStore.setState({
        rawTabs: [
          ...useTabStore.getState().rawTabs,
          remoteTerminal(inProject, {
            id: `terminal:${inProject}`,
            folderId: deviceFolderId(3, 5),
          }) as never,
        ],
      })
      useTabStore.getState().applyTerminalInventory([descriptor("a")], [])

      const ids = useTabStore.getState().rawTabs.map((tab) => tab.id)
      expect(ids).toEqual(
        expect.arrayContaining([
          "terminal:a",
          `terminal:${free}`,
          `terminal:${inProject}`,
        ])
      )
      expect(ids).not.toContain("terminal:gone")

      useTabStore.getState().runSaveEffect()
      await vi.runAllTimersAsync()
      expect(api.savePrimaryTabs).toHaveBeenCalledOnce()
      const saved = (
        api.savePrimaryTabs.mock.calls[0][0] as { terminalId?: string }[]
      ).map((item) => item.terminalId)
      expect(saved).toEqual(["a", free])
    } finally {
      vi.useRealTimers()
    }
  })

  // 后端 `validate_tab` 任一项不合法整批拒绝：字段未知的对方终端只留内存，不拖垮其余 tab。
  it("leaves device terminals with unknown fields out of the save payload", async () => {
    const broken = deviceTerminalId(3, "t-broken")
    vi.useFakeTimers()
    try {
      useTabStore.getState().applyTerminalInventory([descriptor("a")], [])
      useTabStore.getState().hydrate()
      await vi.waitFor(() =>
        expect(useTabStore.getState().tabsHydrated).toBe(true)
      )
      useTabStore.setState({
        rawTabs: [
          ...useTabStore.getState().rawTabs,
          remoteTerminal(broken, {
            folderId: null,
            backendInstanceId: "",
            shell: "",
          }) as never,
        ],
      })

      useTabStore.getState().runSaveEffect()
      await vi.runAllTimersAsync()
      expect(api.savePrimaryTabs).toHaveBeenCalledOnce()
      const saved = (
        api.savePrimaryTabs.mock.calls[0][0] as { terminalId?: string }[]
      ).map((item) => item.terminalId)
      expect(saved).toEqual(["a", free])
      expect(useTabStore.getState().rawTabs.map((tab) => tab.id)).toContain(
        `terminal:${broken}`
      )
    } finally {
      vi.useRealTimers()
    }
  })

  it("drops them once that device's inventory is authoritative", async () => {
    useTabStore.getState().applyTerminalInventory([descriptor("a")], [])
    useTabStore.getState().hydrate()
    await vi.waitFor(() =>
      expect(useTabStore.getState().tabsHydrated).toBe(true)
    )
    expect(useTabStore.getState().rawTabs.map((tab) => tab.id)).toContain(
      `terminal:${free}`
    )

    useTabStore.getState().applyTerminalInventory([descriptor("a")], [3])
    expect(useTabStore.getState().rawTabs.map((tab) => tab.id)).toEqual([
      "terminal:a",
    ])
  })

  it("does not treat a kept device tab as inventory divergence", () => {
    useTabStore.setState({ tabsHydrated: true })
    useTabStore.getState().applyTerminalInventory([descriptor("a")], [])
    refreshTerminalInventory.mockClear()
    useTabStore.getState().handleTabsChanged({
      version: 1,
      origin: "other-client",
      tabs: [remoteTerminal("a"), remoteTerminal(free, { folderId: null })],
    })
    expect(refreshTerminalInventory).not.toHaveBeenCalled()
    expect(useTabStore.getState().rawTabs.map((tab) => tab.id)).toContain(
      `terminal:${free}`
    )
  })
})
