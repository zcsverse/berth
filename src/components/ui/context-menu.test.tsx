import { act, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTextTrigger,
} from "./context-menu"

function setup(touch: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: touch && query === "(pointer: coarse)",
    addEventListener: () => {},
    removeEventListener: () => {},
  }))
  render(
    <ContextMenu>
      <ContextMenuTextTrigger asChild>
        <div>body text</div>
      </ContextMenuTextTrigger>
      <ContextMenuContent>
        <ContextMenuItem>Item</ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
  return screen.getByText("body text")
}

describe("ContextMenuTextTrigger", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("leaves a long press to the system text selection on touch devices", () => {
    const body = setup(true)
    fireEvent.pointerDown(body, { pointerType: "touch" })
    act(() => vi.advanceTimersByTime(1000))
    expect(screen.queryByRole("menu")).toBeNull()
    // 安卓：未取消的 contextmenu 才会带出系统的选字菜单。
    expect(fireEvent.contextMenu(body)).toBe(true)
    expect(screen.queryByRole("menu")).toBeNull()
  })

  it("still opens on right-click with a mouse", () => {
    const body = setup(false)
    expect(fireEvent.contextMenu(body)).toBe(false)
    expect(screen.queryByRole("menu")).not.toBeNull()
  })
})
