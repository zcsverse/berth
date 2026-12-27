import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { expect, it, vi } from "vitest"
import messages from "@/i18n/messages/zh-CN.json"
import { HubSharedKnowledgeView } from "./hub-shared-knowledge-view"

vi.mock("@/lib/knowledge-files", async (original) => ({
  ...(await original<typeof import("@/lib/knowledge-files")>()),
  knowledgeFileProblems: async () => ({ big: "too large to share: 200 MB" }),
}))
const note = (id: string) => ({ id, title: id, folder: null, tags: [] })
const shared = vi.hoisted(() => ({ notes: [] as unknown[] }))
vi.mock("@/lib/hub-knowledge", async (original) => ({
  ...(await original<typeof import("@/lib/hub-knowledge")>()),
  useSharedKnowledge: () => ({
    status: null,
    canWrite: true,
    notes: shared.notes,
    staleNoteIds: {},
    refresh: vi.fn(),
  }),
}))

it("原件没传到 Hub 的文章标出原因，其他的不标", async () => {
  shared.notes = [note("big"), note("fine")]
  render(
    <NextIntlClientProvider locale="zh-CN" messages={messages}>
      <HubSharedKnowledgeView />
    </NextIntlClientProvider>
  )
  const mark = await screen.findByRole("img", { name: /200 MB/ })
  expect(mark.closest("button")).toHaveTextContent("big")
  expect(screen.getAllByRole("img", { name: /没有同步/ })).toHaveLength(1)
})
