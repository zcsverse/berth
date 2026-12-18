import { createElement } from "react"
import { act, cleanup, render } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"

const listPendingAsksMock = vi.fn()
const stopMocks = new Map<string, ReturnType<typeof vi.fn>>()
const onDataChangedMock = vi.fn((topic: string) => {
  const stop = vi.fn()
  stopMocks.set(topic, stop)
  return stop
})

vi.mock("@/lib/agent/berth-group", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listPendingAsks: (...args: unknown[]) => listPendingAsksMock(...args),
}))

vi.mock("@/lib/data-watch", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  onDataChanged: (topic: string, listener: () => void) =>
    onDataChangedMock(topic, listener),
}))

import { GroupPermissionAlerts, syncAskAlerts } from "./group-permission-alerts"

const ask = (seq: number) => ({
  group: "main",
  seq,
  member: "dev-expert",
  text: "rm -rf build",
  dm: null,
})
const describeAsk = () => ({ message: "waiting", open: "Open" })

describe("syncAskAlerts", () => {
  it("同一请求只提醒一次，应答后撤掉，不动别的项目", () => {
    useAppUiStore.setState({ alerts: [] })
    syncAskAlerts(1, [ask(7)], describeAsk)
    syncAskAlerts(1, [ask(7)], describeAsk)
    syncAskAlerts(2, [ask(7)], describeAsk)
    expect(useAppUiStore.getState().alerts).toHaveLength(2)
    expect(useAppUiStore.getState().alerts[0]).toMatchObject({
      level: "warning",
      message: "waiting",
      detail: "rm -rf build",
    })
    expect(useAppUiStore.getState().alerts[0].actions?.[0].label).toBe("Open")
    syncAskAlerts(1, [], describeAsk)
    expect(useAppUiStore.getState().alerts).toHaveLength(1)
    // 用户关掉了：同一请求不再提醒。
    useAppUiStore.setState({ alerts: [] })
    syncAskAlerts(2, [ask(7)], describeAsk)
    expect(useAppUiStore.getState().alerts).toHaveLength(0)
  })
})

describe("GroupPermissionAlerts 增量 diff 订阅", () => {
  afterEach(() => {
    cleanup()
    listPendingAsksMock.mockReset()
    onDataChangedMock.mockClear()
    stopMocks.clear()
    useAppWorkspaceStore.setState({ folders: [], allFolders: [] })
  })

  it("仅对新增 folderId 建立订阅、仅对移除的清理订阅，卸载时全部清理", () => {
    listPendingAsksMock.mockResolvedValue({ ok: true, result: { asks: [] } })
    const makeFolder = (id: number) =>
      ({
        id,
        name: `repo-${id}`,
        path: `/repo-${id}`,
      }) as never

    useAppWorkspaceStore.setState({
      folders: [makeFolder(1), makeFolder(2)],
      allFolders: [makeFolder(1), makeFolder(2)],
    })

    const { unmount } = render(
      createElement(
        NextIntlClientProvider,
        { locale: "en", messages: en },
        createElement(GroupPermissionAlerts)
      )
    )

    expect(listPendingAsksMock).toHaveBeenCalledTimes(2)
    expect(listPendingAsksMock).toHaveBeenCalledWith(1)
    expect(listPendingAsksMock).toHaveBeenCalledWith(2)

    // 移除 folder 1、保留 folder 2、新增 folder 3
    const stop1 = stopMocks.get("space:1")
    const stop2 = stopMocks.get("space:2")
    listPendingAsksMock.mockClear()

    act(() => {
      useAppWorkspaceStore.setState({
        folders: [makeFolder(2), makeFolder(3)],
        allFolders: [makeFolder(2), makeFolder(3)],
      })
    })

    expect(stop1).toHaveBeenCalledTimes(1)
    expect(stop2).not.toHaveBeenCalled()
    expect(listPendingAsksMock).toHaveBeenCalledTimes(1)
    expect(listPendingAsksMock).toHaveBeenCalledWith(3)

    // 卸载时清理剩余全部订阅（folder 2 与 folder 3）
    const stop3 = stopMocks.get("space:3")
    unmount()
    expect(stop2).toHaveBeenCalledTimes(1)
    expect(stop3).toHaveBeenCalledTimes(1)
  })
})
