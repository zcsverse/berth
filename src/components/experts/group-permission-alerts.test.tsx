import { act, cleanup, render } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { useAppUiStore } from "@/stores/app-ui-store"

const mocks = vi.hoisted(() => ({
  asks: vi.fn(),
  threads: vi.fn(),
  openThreadTab: vi.fn(),
  changed: null as null | (() => void),
  topics: [] as string[],
  stop: vi.fn(),
}))
vi.mock("@/lib/agent/berth-group", () => ({
  listGlobalAsks: () => mocks.asks(),
  listGlobalThreads: () => mocks.threads(),
}))
vi.mock("./thread-workspace-tabs", () => ({
  openThreadTab: (...args: unknown[]) => mocks.openThreadTab(...args),
}))
vi.mock("@/lib/data-watch", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  onDataChanged: (topic: string, listener: () => void) => {
    mocks.topics.push(topic)
    mocks.changed = listener
    return mocks.stop
  },
}))

import { GroupPermissionAlerts, syncAskAlerts } from "./group-permission-alerts"

const ask = (seq: number, group = "expert-dev-1") => ({
  group,
  seq,
  member: "dev",
  text: "rm -rf build",
})
const describeAsk = () => ({ message: "waiting", open: "Open" })
const alerts = () => useAppUiStore.getState().alerts

afterEach(() => {
  cleanup()
  syncAskAlerts([], describeAsk)
  useAppUiStore.setState({ alerts: [] })
})

describe("syncAskAlerts", () => {
  it("同一请求只提醒一次，应答后只撤掉它", () => {
    syncAskAlerts([ask(7), ask(7, "group-1")], describeAsk)
    syncAskAlerts([ask(7), ask(7, "group-1")], describeAsk)
    expect(alerts()).toHaveLength(2)
    expect(alerts()[0]).toMatchObject({
      level: "warning",
      message: "waiting",
      detail: "rm -rf build",
    })
    syncAskAlerts([ask(7, "group-1")], describeAsk)
    expect(alerts()).toHaveLength(1)
  })

  it("处理完之前清不掉，也不被别的提醒挤掉；应答后撤掉", () => {
    const ui = useAppUiStore.getState()
    syncAskAlerts([ask(7)], describeAsk)
    for (let i = 0; i < 60; i++) ui.pushAlert("info", `n${i}`)
    expect(alerts()).toHaveLength(51)
    expect(alerts()[0].message).toBe("waiting")

    ui.clearAlerts()
    syncAskAlerts([ask(7)], describeAsk)
    expect(alerts().map((alert) => alert.message)).toEqual(["waiting"])

    syncAskAlerts([], describeAsk)
    expect(alerts()).toHaveLength(0)
  })
})

describe("GroupPermissionAlerts", () => {
  it("只读全局线程一次，有写入再读；点开打开那条对话；卸载时退订", async () => {
    mocks.asks.mockResolvedValue({ ok: true, result: { asks: [] } })
    mocks.threads.mockResolvedValue({
      ok: true,
      result: { threads: [{ name: "expert-dev-1", title: "修构建" }] },
    })
    const { unmount } = render(
      <NextIntlClientProvider locale="en" messages={en}>
        <GroupPermissionAlerts />
      </NextIntlClientProvider>
    )
    await act(async () => {})
    expect(mocks.asks).toHaveBeenCalledTimes(1)
    expect(mocks.topics).toEqual(["global:threads"])

    mocks.asks.mockResolvedValue({ ok: true, result: { asks: [ask(3)] } })
    await act(async () => mocks.changed?.())
    expect(alerts()).toHaveLength(1)
    const open = alerts()[0].actions?.[0]
    if (!open || !("run" in open)) throw new Error("提醒没有打开操作")
    await act(async () => open.run())
    expect(mocks.openThreadTab).toHaveBeenCalledWith("expert-dev-1", "修构建")

    unmount()
    expect(mocks.stop).toHaveBeenCalledTimes(1)
  })
})
