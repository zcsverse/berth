import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  clearDocument,
  registerDocument,
  resetDocumentContextStore,
  useDocumentContextStore,
} from "./document-context-store"

const { setCurrentDocumentContext } = vi.hoisted(() => ({
  setCurrentDocumentContext: vi.fn(),
}))

vi.mock("@/lib/api", () => ({ setCurrentDocumentContext }))

beforeEach(() => {
  resetDocumentContextStore()
})

afterEach(() => {
  vi.clearAllMocks()
  resetDocumentContextStore()
})

const get = () => useDocumentContextStore.getState()

it("公开 store 和渲染适配层不再提供文档投递动作或回执", async () => {
  const documentContext = await import("./document-context-store")
  const { useDocumentContext } = await import("@/contexts/document-context")
  expect(documentContext).not.toHaveProperty("sendDocument")
  expect(useDocumentContext()).not.toHaveProperty("sendDocument")
  expect(get()).not.toHaveProperty("lastReport")
})

describe("registerDocument", () => {
  it("注册文档后 current 暴露文档", () => {
    registerDocument({ kind: "file", path: "/tmp/a.md", content: "hi" })
    expect(get().current?.document.path).toBe("/tmp/a.md")
  })

  it("仅元数据更新保留已有 content 快照", () => {
    registerDocument({ kind: "file", path: "/tmp/a.md", content: "body" })
    registerDocument({ kind: "file", path: "/tmp/a.md", title: "A" })
    expect(get().current?.document.content).toBe("body")
    expect(get().current?.document.title).toBe("A")
  })

  it("换文档替换整个上下文", () => {
    registerDocument({ kind: "file", path: "/tmp/a.md", content: "a" })
    registerDocument({ kind: "pdf", path: "/tmp/b.pdf", content: "b" })
    expect(get().current?.document.kind).toBe("pdf")
    expect(get().current?.document.content).toBe("b")
  })

  it("空 kind 被忽略", () => {
    registerDocument({ kind: "  " })
    expect(get().current).toBeNull()
  })

  it("登记本身不调用后端（由工作区上报统一负责）", () => {
    registerDocument({ kind: "file", path: "/tmp/a.md", content: "body" })
    clearDocument()
    expect(setCurrentDocumentContext).not.toHaveBeenCalled()
  })
})

describe("clearDocument", () => {
  it("清空当前文档", () => {
    registerDocument({ kind: "file", path: "/tmp/a.md" })
    clearDocument()
    expect(get().current).toBeNull()
  })

  it("id 不匹配时不动", () => {
    registerDocument({ kind: "file", path: "/tmp/a.md", id: "doc-1" })
    clearDocument("doc-other")
    expect(get().current?.document.path).toBe("/tmp/a.md")
  })
})
