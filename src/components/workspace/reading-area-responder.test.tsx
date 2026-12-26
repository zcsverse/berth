import { cleanup, fireEvent, render } from "@testing-library/react"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { ContentQuery } from "@/lib/api"
import { ReadingAreaResponder } from "./reading-area-responder"

const mocks = vi.hoisted(() => ({
  handler: null as ((query: ContentQuery) => void) | null,
  complete: vi.fn(async () => {}),
  list: vi.fn(() => "list"),
  active: vi.fn<(id: string) => Promise<void>>(async () => {}),
}))
vi.mock("@/lib/api", () => ({
  CONTENT_QUERY_EVENT: "workspace://content-query",
  completeContentQuery: mocks.complete,
  reportWorkspacePageActive: mocks.active,
}))
vi.mock("@/lib/platform", () => ({
  isDesktop: () => true,
  subscribe: async (_: string, handler: (query: ContentQuery) => void) => {
    mocks.handler = handler
    return () => {}
  },
}))
vi.mock("@/lib/files/reading-area", () => ({
  listReadingArea: mocks.list,
}))

vi.mock("@/lib/diagnostics/ui-inspect", () => ({
  inspectUi: () => "ui",
  watchUi: () => () => {},
}))

beforeEach(() => {
  mocks.complete.mockClear()
  mocks.active.mockClear()
})
afterEach(cleanup)

const ask = (query: Partial<ContentQuery>) =>
  mocks.handler!({
    requestId: 1,
    clientId: null,
    what: "content",
    ...query,
  })

it("只答问所有页面或点名问自己的查询", () => {
  render(<ReadingAreaResponder />)
  ask({ clientId: "someone-else" })
  expect(mocks.complete).not.toHaveBeenCalled()
  ask({})
  expect(mocks.complete).toHaveBeenLastCalledWith(1, "list")
  ask({ what: "ui" })
  expect(mocks.complete).toHaveBeenLastCalledWith(1, "ui")
})

it("整理内容时出错也要回话并说明原因", () => {
  render(<ReadingAreaResponder />)
  mocks.list.mockImplementationOnce(() => {
    throw new TypeError("boom")
  })
  ask({})
  expect(mocks.complete).toHaveBeenLastCalledWith(1, {
    error: "TypeError: boom",
  })
})

it("获得焦点或脚本触发的事件不算用户在操作", () => {
  render(<ReadingAreaResponder />)
  window.dispatchEvent(new Event("focus"))
  document.dispatchEvent(new Event("visibilitychange"))
  fireEvent.keyDown(document.body, { key: "a" })
  expect(mocks.active).not.toHaveBeenCalled()
})

it("点进内嵌页面算用户在操作", () => {
  render(<ReadingAreaResponder />)
  const frame = document.createElement("iframe")
  document.body.append(frame)
  frame.focus()
  window.dispatchEvent(new Event("blur"))
  expect(mocks.active).toHaveBeenCalledTimes(1)
  frame.remove()
})
