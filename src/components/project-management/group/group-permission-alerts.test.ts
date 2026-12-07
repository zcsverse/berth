import { describe, expect, it } from "vitest"
import { useAppUiStore } from "@/stores/app-ui-store"
import { syncAskAlerts } from "./group-permission-alerts"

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
