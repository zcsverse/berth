import type { MouseEvent } from "react"
import { describe, expect, it, vi } from "vitest"

import {
  handleMiddleClickClose,
  randomUUID,
  sha256Hex,
  sha256HexFallback,
} from "./utils"

function mouseEventWithButton(button: number) {
  const preventDefault = vi.fn()
  const event = { button, preventDefault } as unknown as MouseEvent
  return { event, preventDefault }
}

describe("handleMiddleClickClose", () => {
  it("closes and prevents default on middle-click (button 1)", () => {
    const onClose = vi.fn()
    const { event, preventDefault } = mouseEventWithButton(1)

    handleMiddleClickClose(event, onClose)

    expect(onClose).toHaveBeenCalledTimes(1)
    expect(preventDefault).toHaveBeenCalledTimes(1)
  })

  it("ignores left-click (button 0)", () => {
    const onClose = vi.fn()
    const { event, preventDefault } = mouseEventWithButton(0)

    handleMiddleClickClose(event, onClose)

    expect(onClose).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
  })

  it("ignores right-click (button 2) so the context menu still opens", () => {
    const onClose = vi.fn()
    const { event, preventDefault } = mouseEventWithButton(2)

    handleMiddleClickClose(event, onClose)

    expect(onClose).not.toHaveBeenCalled()
    expect(preventDefault).not.toHaveBeenCalled()
  })
})

describe("non-secure context crypto helpers", () => {
  it("computes standard FIPS 180-4 SHA-256 vectors in pure JS", async () => {
    const enc = new TextEncoder()
    expect(sha256HexFallback(enc.encode(""))).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    )
    expect(sha256HexFallback(enc.encode("abc"))).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
    )
    expect(await sha256Hex(enc.encode("hello berth"))).toBe(
      sha256HexFallback(enc.encode("hello berth"))
    )
  })

  it("generates valid RFC 4122 UUID v4 strings", () => {
    const id = randomUUID()
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )
  })
})
