import { fireEvent } from "@testing-library/react"
import { afterEach, beforeEach, expect, it } from "vitest"
import { useSidebarViewStore } from "@/components/layout/sidebar/views"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useTabStore } from "@/stores/tab-store"
import { useWorkspaceLayoutStore } from "@/stores/workspace-layout-store"
import { readTimeline, resetTimeline } from "./timeline"
import { inspectUi, watchUi } from "./ui-inspect"

let stop = () => {}
beforeEach(() => {
  resetTimeline()
})
afterEach(() => {
  stop()
  stop = () => {}
  document.body.innerHTML = ""
})

const clicks = () =>
  readTimeline()
    .filter((entry) => entry.kind === "click")
    .map((entry) => entry.text)

it("记控件名，不记输入的内容、会话标题、终端和正文", () => {
  document.body.innerHTML = `
    <button id="save">保存<svg></svg></button>
    <button id="off" disabled>发布</button>
    <input id="field" placeholder="搜索" value="secret">
    <div class="xterm"><button id="term">secret</button></div>
    <button id="session" data-agent-session="1" aria-label="secret prompt">secret prompt</button>
    <a id="link" href="#">secret text</a>
    <p id="text" class="prose">secret text</p>`
  stop = watchUi()
  for (const id of ["save", "off", "field", "term", "session", "link", "text"])
    fireEvent.pointerDown(document.getElementById(id)!)
  expect(clicks()).toEqual([
    'button "保存"',
    'button "发布" (disabled)',
    'input "搜索"',
    "button",
    "button",
    "a",
    '<p class="prose">',
  ])
})

it("菜单松手时补发的 click 不重复记，键盘触发的照记", () => {
  document.body.innerHTML = `<button id="a">A</button><button id="b">B</button>`
  stop = watchUi()
  const [a, b] = document.querySelectorAll("button")
  fireEvent.pointerDown(a)
  a.click()
  b.click()
  expect(clicks()).toEqual(['button "A"', 'button "B"'])
})

it("切换标签和页面错误都在时间线里", () => {
  stop = watchUi()
  useWorkspaceLayoutStore.setState({
    activeWorkspaceTab: { kind: "global", id: "settings" as never },
  })
  window.dispatchEvent(
    new ErrorEvent("error", { error: new TypeError("x is undefined") })
  )
  expect(readTimeline().slice(-2)).toMatchObject([
    { kind: "view", text: "settings" },
    { kind: "error", text: "TypeError: x is undefined" },
  ])
})

it("焦点在终端时，也看得出设置还开在中间栏、侧栏换成了别的视图", () => {
  useAppUiStore.setState({ sidebarOpen: true, auxPanelOpen: true })
  const terminal = {
    id: "t",
    kind: "terminal",
    title: "secret prompt",
    isPinned: true,
  }
  useTabStore.setState({
    tabs: [terminal] as never,
    rawTabs: [terminal] as never,
  })
  useWorkspaceLayoutStore.getState().openGlobalTab("settings")
  useSidebarViewStore.setState({ view: "settings" })
  stop = watchUi()
  useSidebarViewStore.setState({ view: "plugin:translate/study" })
  useWorkspaceLayoutStore.setState({
    activeWorkspaceTab: { kind: "primary", id: "t" },
  })
  const seen = inspectUi()
  expect(seen.panes).toEqual([
    { pane: "main", shows: "settings", focused: false },
    { pane: "right panel", shows: "terminal", focused: true },
  ])
  expect(seen.sidebar).toBe("plugin:translate/study")
  expect(readTimeline().map((entry) => entry.text)).toContain(
    "sidebar plugin:translate/study"
  )
  expect(JSON.stringify(seen)).not.toContain("secret")

  // 离开设置后中间留空：设置标签还开着，但不再报成正显示的内容
  useAppUiStore.setState({ sidebarOpen: false })
  useWorkspaceLayoutStore.setState({
    activeWorkspaceTab: { kind: "global", id: "settings" },
  })
  useWorkspaceLayoutStore.getState().leaveGlobalTab()
  expect(inspectUi()).toMatchObject({
    sidebar: null,
    panes: [{ shows: "no tab" }, { shows: "terminal" }],
  })
})
