import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { ExpertEditor, useExpertCatalog } from "./expert-editor"

const { operation, hubAssetsState, toastError, pushed } = vi.hoisted(() => ({
  operation: vi.fn(),
  hubAssetsState: vi.fn(),
  toastError: vi.fn(),
  pushed: { current: () => {} },
}))
vi.mock("@/lib/runtime-bridge", () => ({ runtimeBridgeOperation: operation }))
vi.mock("@/lib/transport", async (original) => ({
  ...(await original<object>()),
  hubAssetsState,
}))
vi.mock("@/lib/notify", () => ({ toast: { error: toastError } }))
vi.mock("@/lib/data-watch", () => ({
  EXPERTS_TOPIC: "experts",
  useDataReload: (_: string, reload: () => void) => {
    pushed.current = reload
  },
}))
vi.mock("./expert-settings", () => ({ ExpertRuntimePanel: () => null }))
vi.mock("./group-experts", () => ({
  useGlobalExpertRuntimes: () => ({ entries: [], reload: () => {} }),
}))

let name = "Dev"
let modified = 1

async function open() {
  render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <ExpertEditor id="dev" onDeleted={() => {}} />
    </NextIntlClientProvider>
  )
  return (await screen.findByRole("textbox", {
    name: "Name",
  })) as HTMLInputElement
}

/** Hub 上改了名字，本机文件跟着换掉并推送。 */
async function hubRenames(next: string) {
  name = next
  modified += 1
  await act(async () => pushed.current())
}

beforeEach(() => {
  name = "Dev"
  modified = 1
  toastError.mockReset()
  useExpertCatalog.setState({ byDevice: {} })
  hubAssetsState.mockResolvedValue({ canEdit: true, shared: [], problems: {} })
  operation.mockReset().mockImplementation(async ({ method }) => ({
    ok: true,
    result:
      method === "expert.asset"
        ? "text"
        : {
            home: "/h",
            experts: [
              {
                id: "dev",
                expert: {
                  name,
                  prompt: "dev",
                  skills: [],
                  mcp: [],
                  plugins: [],
                },
                promptText: "",
                modified,
                error: null,
                issues: [],
              },
            ],
            skills: [{ id: "big", description: null }],
            mcp: [],
            plugins: [],
            invalid: { skills: [], mcp: [], plugins: [] },
          },
  }))
})

describe("ExpertEditor", () => {
  it("follows the Hub but keeps unsaved edits and never saves over a newer version", async () => {
    const input = await open()
    await hubRenames("From Hub")
    expect(input.value).toBe("From Hub")

    fireEvent.change(input, { target: { value: "Mine" } })
    await hubRenames("Newer")
    expect(input.value).toBe("Mine")

    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(toastError).toHaveBeenCalledWith(en.ExpertsSettings.changedElsewhere)
    expect(
      operation.mock.calls.some(([call]) => call.method === "expert.save")
    ).toBe(false)

    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }))
    expect(input.value).toBe("Newer")
  })

  it("is read-only for shared experts on a device that cannot edit, and says what is not synced", async () => {
    hubAssetsState.mockResolvedValue({
      canEdit: false,
      shared: ["expert/dev"],
      problems: { "skill/big": "too large" },
    })
    const input = await open()
    await waitFor(() => expect(input.readOnly).toBe(true))
    expect(
      (screen.getByRole("button", { name: "Delete" }) as HTMLButtonElement)
        .disabled
    ).toBe(true)
    fireEvent.click(screen.getByRole("button", { name: "big" }))
    expect(await screen.findByText(/big is not synced.*too large/)).toBeTruthy()
  })
})
