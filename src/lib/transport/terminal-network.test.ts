import { afterEach, describe, expect, it } from "vitest"
import { deviceTerminalId } from "./device"
import { isNetworkTerminal } from "./terminal-network"

describe("isNetworkTerminal", () => {
  const originalWindow = globalThis.window

  afterEach(() => {
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: originalWindow,
    })
  })

  function setWindow(value: object): void {
    Object.defineProperty(globalThis, "window", { configurable: true, value })
  }

  it("本机桌面：设备终端过网络，本机终端不过", () => {
    setWindow({})
    expect(isNetworkTerminal(deviceTerminalId(3, "t-1"))).toBe(true)
    expect(isNetworkTerminal("t-1")).toBe(false)
  })

  it("远程浏览器：任何终端都过网络", () => {
    setWindow({ __BERTH_REMOTE__: { isRemote: true } })
    expect(isNetworkTerminal("t-1")).toBe(true)
    expect(isNetworkTerminal(deviceTerminalId(3, "t-1"))).toBe(true)
  })
})
