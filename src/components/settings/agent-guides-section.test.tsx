import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import type { AgentGuide } from "@/lib/transport/agent-guides"
import { AgentGuidesSection } from "./agent-guides-section"

const { hubAssetsState, save, toastError, pushed, guides } = vi.hoisted(() => ({
  hubAssetsState: vi.fn(),
  save: vi.fn(),
  toastError: vi.fn(),
  pushed: { current: async () => {} },
  guides: { current: [] as AgentGuide[] },
}))
vi.mock("@/lib/transport", async (original) => ({
  ...(await original<object>()),
  hubAssetsState,
}))
vi.mock("@/lib/transport/agent-guides", () => ({
  listAgentGuides: async () => guides.current,
  saveAgentGuide: save,
}))
vi.mock("@/lib/notify", () => ({ toast: { error: toastError } }))
vi.mock("@/lib/platform", async (original) => ({
  ...(await original<object>()),
  confirmDialog: async () => true,
}))
vi.mock("@/lib/data-watch", () => ({
  EXPERTS_TOPIC: "experts",
  useDataReload: (_: string, reload: () => Promise<void>) => {
    pushed.current = reload
  },
}))

const write = (id: string, text: string) => {
  guides.current = guides.current.map((guide) =>
    guide.id === id ? { ...guide, text } : guide
  )
}

async function open(name: string) {
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <AgentGuidesSection />
    </NextIntlClientProvider>
  )
  fireEvent.click(await screen.findByRole("button", { name }))
}

const box = () => screen.getByRole("textbox") as HTMLTextAreaElement

beforeEach(() => {
  guides.current = [
    { id: "guide", kind: "rules", default: "Built in", text: "" },
    { id: "review", kind: "topic", default: "", text: "Mine" },
    { id: "berth_list", kind: "tool", default: "Start here", text: "" },
  ]
  hubAssetsState.mockResolvedValue({ canEdit: true, shared: [], problems: {} })
  toastError.mockReset()
  save.mockReset().mockImplementation(async (id, text) => write(id, text))
})

it("edits a tool on top of its default and restores it", async () => {
  await open("berth_list")
  expect(box().value).toBe("Start here")
  fireEvent.change(box(), { target: { value: "My words" } })
  fireEvent.click(screen.getByRole("button", { name: "Save" }))
  await screen.findByText("Start here")
  expect(save).toHaveBeenCalledWith("berth_list", "My words", "")

  fireEvent.click(screen.getByRole("button", { name: "Restore default" }))
  await waitFor(() => expect(box().value).toBe("Start here"))
  expect(save).toHaveBeenLastCalledWith("berth_list", "", "My words")
})

it("keeps unsaved text and never saves over a newer version", async () => {
  await open("Every session")
  expect(screen.getByText("Built in")).toBeTruthy()
  fireEvent.change(box(), { target: { value: "Mine" } })
  write("guide", "From Hub")
  await act(() => pushed.current())
  expect(box().value).toBe("Mine")
  fireEvent.click(screen.getByRole("button", { name: "Save" }))
  expect(toastError).toHaveBeenCalledWith(en.AgentGuides.changedElsewhere)
  expect(save).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole("button", { name: "Discard changes" }))
  expect(box().value).toBe("From Hub")
})

it("is read-only on a device that cannot edit", async () => {
  hubAssetsState.mockResolvedValue({ canEdit: false, shared: [], problems: {} })
  await open("review Edited")
  expect(box().readOnly).toBe(true)
  expect(screen.queryByRole("button", { name: "Restore default" })).toBeNull()
})
