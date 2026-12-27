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
        onClose={() => {}}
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

  it("按种类分组；关闭只关这一个，不切换也不收起", () => {
    touch = false
    const onSelect = vi.fn()
    const onClose = vi.fn()
    const entry = (id: string, kind: string, extra: object) =>
      ({
        key: `file:${id}`,
        ref: { kind: "file", id },
        fileTab: { id, kind, title: id, description: null, ...extra },
      }) as never
    const born = { lifetime: "global" }
    const source = { ...born, path: "/data/knowledge-cache/n/a.pdf" }
    render(
      <NextIntlClientProvider locale="zh-CN" messages={messages}>
        <TabListMenu
          entries={[
            entry("网页甲", "browser", born),
            entry("原件甲", "file", source),
            entry("固定甲", "file", { ...born, pinnedByUser: true }),
            entry("文件甲", "file", { lifetime: "project" }),
          ]}
          activeKey={null}
          onSelect={onSelect}
          onClose={onClose}
        />
      </NextIntlClientProvider>
    )
    fireEvent.click(screen.getByRole("button"))
    const groups = [...document.querySelectorAll("[cmdk-group]")].map((group) =>
      [
        group.querySelector("[cmdk-group-heading]")?.textContent,
        ...[...group.querySelectorAll("[cmdk-item]")].map((e) => e.textContent),
      ].join(" ")
    )
    expect(groups).toEqual([
      "当前项目 文件甲",
      "网页 网页甲",
      "知识 原件甲",
      "固定 固定甲",
    ])
    fireEvent.click(screen.getByLabelText("关闭 网页甲"))
    expect(onClose.mock.calls[0][0].ref).toEqual({ kind: "file", id: "网页甲" })
    expect(onSelect).not.toHaveBeenCalled()
    expect(screen.getAllByRole("option")).toHaveLength(4)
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
