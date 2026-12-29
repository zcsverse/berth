import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { GroupLogLine } from "@/lib/agent/berth-group"
import en from "@/i18n/messages/en.json"

vi.mock("@/components/ai-elements/message", () => ({
  MessageResponse: ({ children }: { children: string }) => <p>{children}</p>,
}))

import { TurnFlow, turnBlocks } from "./turn-flow"

const onOpenFile = vi.fn()
const show = (steps: GroupLogLine[], text = "", running = false) =>
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <TurnFlow {...{ text, steps, running, onOpenFile }} />
    </NextIntlClientProvider>
  )

describe("TurnFlow", () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it("puts each step where it happened and merges neighbouring looks", () => {
    const read = { text: "read", kind: "read", path: "a.ts", at: 4 }
    const run = { text: "ls", kind: "execute", at: 4 }
    const again = { text: "read", kind: "read", path: "b.ts", at: 9 }
    expect(
      turnBlocks("先看看。\n\n再改。\n\n好了", [read, read, run, again])
    ).toEqual([
      { text: "先看看。" },
      { look: [read, read] },
      { step: run },
      { text: "再改。" },
      { look: [again] },
      { text: "好了" },
    ])
    // 旧对话：没有位置，步骤都在回答前面
    const old = { text: "Run echo" }
    expect(turnBlocks("done", [old, old])).toEqual([
      { look: [old, old] },
      { text: "done" },
    ])
  })

  it("opens a command's output and a file's changes, and shows failures right away", async () => {
    const user = userEvent.setup()
    show([
      { text: "`pnpm lint`", kind: "execute", ms: 1840, output: "clean" },
      { text: "pnpm test", kind: "execute", error: true, output: "1 failed" },
      {
        text: "edit",
        kind: "edit",
        path: "src/a.ts",
        diff: " x\n-old\n+new\n@@\n y",
        added: 1,
        removed: 1,
      },
    ])
    expect(screen.getByText("1 failed")).toBeVisible()
    expect(screen.queryByText("clean")).toBeNull()
    const lint = screen.getByRole("button", { name: /pnpm lint/ })
    expect(lint).toHaveTextContent("1.8s")
    await user.click(lint)
    expect(screen.getByText("clean")).toBeVisible()
    await user.click(screen.getByRole("button", { name: /Edit a.ts/ }))
    expect(screen.getByText("+new")).toHaveClass("bg-git-added/15")
    await user.click(screen.getByRole("button", { name: "Open src/a.ts" }))
    expect(onOpenFile).toHaveBeenCalledWith("src/a.ts")
  })

  it("lists what was read, and opens the file", async () => {
    const user = userEvent.setup()
    const read = { text: "read", kind: "read", path: "src/a.ts" }
    show([read, read, { text: "grep foo", kind: "search" }])
    await user.click(
      screen.getByRole("button", { name: "Read 1 file, Searched 1 time" })
    )
    expect(screen.getByText("grep foo")).toBeVisible()
    await user.click(screen.getAllByRole("button", { name: "Read a.ts" })[0])
    expect(onOpenFile).toHaveBeenCalledWith("src/a.ts")
  })

  it("says what is running now, or that it is thinking", () => {
    show(
      [{ text: "read", kind: "read", path: "a.ts", running: true }],
      "",
      true
    )
    expect(screen.getByText("Reading a.ts")).toBeVisible()
    expect(screen.queryByText("Thinking")).toBeNull()
    cleanup()
    show([{ text: "read", kind: "read", path: "a.ts" }], "", true)
    expect(screen.getByText("Thinking")).toBeVisible()
    cleanup()
    show([], "Answering", true)
    expect(screen.queryByText("Thinking")).toBeNull()
  })
})
