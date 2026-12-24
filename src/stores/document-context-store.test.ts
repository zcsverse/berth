import { beforeEach, expect, it } from "vitest"
import {
  registerDocument,
  registeredDocument,
  resetDocumentContextStore,
} from "./document-context-store"

beforeEach(resetDocumentContextStore)

it("切到别的文档后，先前登记的正文仍在", () => {
  registerDocument({ id: "a", kind: "task", content: "one" })
  registerDocument({ id: "b", kind: "task", content: "two" })
  expect(registeredDocument("a")?.content).toBe("one")
  expect(registeredDocument("c")).toBeNull()
})

it("仅元数据更新保留正文，修订号变化则丢弃旧正文", () => {
  registerDocument({ id: "a", kind: "task", content: "body", revision: "1" })
  registerDocument({ id: "a", kind: "task", title: "A" })
  expect(registeredDocument("a")).toMatchObject({ title: "A", content: "body" })
  registerDocument({ id: "a", kind: "task", content: null, revision: "2" })
  expect(registeredDocument("a")?.content).toBeNull()
})

it("只留最近用过的若干份，空 kind 被忽略", () => {
  registerDocument({ id: "blank", kind: "  " })
  expect(registeredDocument("blank")).toBeNull()
  for (let n = 0; n < 40; n++)
    registerDocument({ id: `d${n}`, kind: "task", content: "x" })
  expect(registeredDocument("d0")).toBeNull()
  expect(registeredDocument("d39")?.content).toBe("x")
})
