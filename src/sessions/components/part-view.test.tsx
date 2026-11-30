import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import type { ContentBlock, SessionPart } from "@/lib/types"
import { ProcessParts, PromptParts, type PlacedPart } from "./part-view"

const raw = vi.hoisted(() => ({ blocks: [] as unknown[] }))
vi.mock("@/sessions/transcript-toc", () => ({
  loadRawTurns: vi.fn(async () => [
    { id: "t", entry: 0, role: "assistant", timestamp: "", blocks: raw.blocks },
  ]),
}))
vi.mock("@/components/ai-elements/lazy-code-block", () => ({
  CodeBlock: ({ code }: { code: string }) => <pre>{code}</pre>,
}))
vi.mock("@/components/diff/unified-diff-preview", () => ({
  UnifiedDiffPreview: ({ diffText }: { diffText: string }) => (
    <pre data-testid="diff">{diffText}</pre>
  ),
}))
vi.mock("@/components/ai-elements/terminal", () => ({
  Terminal: ({ output }: { output: string }) => (
    <pre data-testid="terminal">{output}</pre>
  ),
}))

function placed(part: SessionPart): PlacedPart {
  return { entry: 0, part, ordinal: 0 }
}

async function expand(part: SessionPart, blocks: ContentBlock[]) {
  raw.blocks = blocks
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <ProcessParts
        source={{ conversationId: 1, generation: 1 }}
        parts={[placed(part)]}
      />
    </NextIntlClientProvider>
  )
  // 单个调用也收在工具组里：先展开组，再点开卡片（提问、计划、委托自成一卡）
  if (!["question", "plan", "delegate"].includes(part.kind))
    fireEvent.click(screen.getAllByRole("button")[0])
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: /editor|run|ask/ }))
  })
}

describe("ToolPartCard expanded body", () => {
  it("renders declared edits and commands from berth.detail, whatever the agent's own field names", async () => {
    await expand(
      {
        role: "assistant",
        kind: "edit",
        tool: "editor",
        call: "c1",
        title: "editor",
      },
      [
        {
          type: "tool_use",
          tool_use_id: "c1",
          tool_name: "editor",
          input_preview: '{"file":"a.rs","from":"x","to":"y"}',
          meta: {
            "berth.detail": {
              kind: "edit",
              edits: [{ path: "a.rs", old: "x\n", new: "y\n" }],
            },
          },
        },
        {
          type: "tool_result",
          tool_use_id: "c1",
          output_preview: "ok",
          is_error: false,
        },
      ]
    )
    const diff = screen.getByTestId("diff").textContent ?? ""
    expect(diff).toContain("-x")
    expect(diff).toContain("+y")
    expect(screen.queryByText(/"from"/)).toBeNull()
  })

  it("falls back to the raw input for undeclared tools and shows command output in a terminal", async () => {
    await expand(
      {
        role: "assistant",
        kind: "command",
        tool: "run",
        call: "c2",
        title: "run",
      },
      [
        {
          type: "tool_use",
          tool_use_id: "c2",
          tool_name: "run",
          input_preview: '{"cmd":"ls"}',
        },
        {
          type: "tool_result",
          tool_use_id: "c2",
          output_preview: "a.txt",
          is_error: false,
        },
      ]
    )
    expect(screen.getByText(/"cmd": "ls"/)).toBeTruthy()
    expect(screen.getByTestId("terminal").textContent).toBe("a.txt")
  })

  it("shows tool result images and renders question answers as markdown", async () => {
    await expand(
      {
        role: "assistant",
        kind: "question",
        tool: "ask",
        call: "c3",
        title: "ask",
      },
      [
        {
          type: "tool_use",
          tool_use_id: "c3",
          tool_name: "ask",
          input_preview: "{}",
        },
        {
          type: "tool_result",
          tool_use_id: "c3",
          output_preview: "**yes**",
          is_error: false,
          images: [{ data: "AAAA", mime_type: "image/png" }],
        },
      ]
    )
    expect(screen.getByText("yes")).toBeTruthy()
    expect(screen.queryByText(/\*\*yes/)).toBeNull()
    expect(screen.getByRole("img").getAttribute("src")).toContain(
      "data:image/png;base64,AAAA"
    )
  })
})

describe("PromptParts images", () => {
  it("loads the pasted images of the turn on click", async () => {
    raw.blocks = [
      { type: "text", text: "look" },
      { type: "image", data: "BBBB", mime_type: "image/jpeg" },
    ]
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <PromptParts
          source={{ conversationId: 1, generation: 1 }}
          parts={[
            { entry: 0, part: { role: "user", kind: "image" }, ordinal: 0 },
          ]}
        />
      </NextIntlClientProvider>
    )
    await act(async () => {
      fireEvent.click(screen.getByRole("button"))
    })
    expect(screen.getByRole("img").getAttribute("src")).toContain("BBBB")
  })
})
