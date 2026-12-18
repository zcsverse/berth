import { describe, expect, it, vi } from "vitest"
import { bindTerminalOsc52, decodeOsc52 } from "./terminal-osc52"

const b64 = (s: string) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(s)))

describe("OSC 52", () => {
  it("解码 UTF-8 文本，拒绝读剪贴板与非法负载", () => {
    expect(decodeOsc52(`c;${b64("你好 hi")}`)).toBe("你好 hi")
    expect(decodeOsc52(`;${b64("x")}`)).toBe("x")
    expect(decodeOsc52("c;?")).toBeNull()
    expect(decodeOsc52("c;")).toBeNull()
    expect(decodeOsc52("c;%%%")).toBeNull()
    expect(decodeOsc52("nosep")).toBeNull()
  })

  it("只在激活态写剪贴板，且总是吞掉序列", () => {
    let handler: (data: string) => boolean = () => false
    const term = {
      parser: {
        registerOscHandler: (_id: number, h: (data: string) => boolean) => {
          handler = h
          return { dispose() {} }
        },
      },
    } as unknown as Parameters<typeof bindTerminalOsc52>[0]
    let active = false
    const write = vi.fn()
    bindTerminalOsc52(term, { canWrite: () => active, write })

    expect(handler(`c;${b64("a")}`)).toBe(true)
    expect(write).not.toHaveBeenCalled()
    active = true
    expect(handler(`c;${b64("b")}`)).toBe(true)
    expect(handler("c;?")).toBe(true)
    expect(write.mock.calls).toEqual([["b"]])
  })
})
