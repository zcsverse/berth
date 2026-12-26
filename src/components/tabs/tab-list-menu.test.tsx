import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest"
import messages from "@/i18n/messages/zh-CN.json"
import { TabListMenu, tabListDetail } from "./workspace-tab-strip"

const file = (id: string, title: string) =>
  ({
    key: `file:${id}`,
    ref: { kind: "file", id },
    fileTab: { id, kind: "file", title, description: `/repo/src/${title}` },
  }) as never

let touch = false
beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn()
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  )
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === "(hover: none)" && touch,
    addEventListener() {},
    removeEventListener() {},
  }))
})
afterEach(cleanup)

function open(isTouch: boolean) {
  touch = isTouch
  const onSelect = vi.fn()
  render(
    <NextIntlClientProvider locale="zh-CN" messages={messages}>
      <TabListMenu
        entries={[file("a", "a.ts"), file("b", "b.ts"), file("c", "c.ts")]}
        activeKey="file:b"
        onSelect={onSelect}
      />
    </NextIntlClientProvider>
  )
  fireEvent.click(screen.getByRole("button"))
  return onSelect
}
const selected = () =>
  document.querySelector("[cmdk-item][data-selected=true]")?.textContent

describe("全部标签列表", () => {
  it("标出当前标签；指针经过不改选中项，点击仍能切换", () => {
    const onSelect = open(false)
    const [first, second] = screen.getAllByRole("option")
    expect(second).toHaveAttribute("aria-current", "true")
    expect(first.querySelector("svg")).not.toBeNull()
    expect(selected()).toContain("b.ts")
    fireEvent.pointerMove(first)
    expect(selected()).toContain("b.ts")
    fireEvent.click(first)
    expect(onSelect).toHaveBeenCalledWith({ kind: "file", id: "a" })
  })

  it("触屏打开时不聚焦搜索框，桌面聚焦", () => {
    open(true)
    expect(screen.getByRole("combobox")).not.toHaveFocus()
    cleanup()
    open(false)
    expect(screen.getByRole("combobox")).toHaveFocus()
  })

  it("先打目录或先打文件名都搜得到", () => {
    open(false)
    for (const text of ["src b.ts", "b.ts src"]) {
      fireEvent.change(screen.getByRole("combobox"), {
        target: { value: text },
      })
      expect(screen.getAllByRole("option")).toHaveLength(1)
    }
  })

  it("只写项目内的目录，根目录的文件不写", () => {
    const folders = [{ id: 1, path: "/repo", name: "repo", project: null }]
    const detail = (title: string, description: string | null) =>
      tabListDetail({ title, description }, folders as never)
    expect(detail("a.ts", "/repo/src/x/a.ts")).toBe("src/x")
    expect(detail("a.ts", "/repo/a.ts")).toBe("")
    expect(detail("设备", null)).toBe("")
  })
})
