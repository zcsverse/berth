import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { useExpertCatalog } from "./expert-catalog"
import { ExpertEditor } from "./expert-editor"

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
vi.mock("@/stores/tools-settings-store", () => ({
  useToolsSettingsStore: (pick: (state: object) => unknown) =>
    pick({
      programs: { pi: { installed: true, version: "0.44.0" } },
      loadProgram: vi.fn(),
    }),
}))
vi.mock("@/lib/notify", () => ({ toast: { error: toastError } }))
vi.mock("@/lib/data-watch", () => ({
  EXPERTS_TOPIC: "experts",
  EXPERT_MEMORY_TOPIC: "memory",
  useDataReload: (topic: string, reload: () => void) => {
    if (topic === "experts") pushed.current = reload
  },
}))
vi.mock("@/hooks/use-agent-profiles", () => ({
  useAgentProfiles: () => ({
    agents: [
      { id: "pi", name: "Pi", acp: true },
      { id: "claude", name: "Claude Code", acp: true },
    ],
    refresh: () => {},
  }),
  findAgentProfile: (agents: { id: string }[], id: string) =>
    agents.find((agent) => agent.id === id),
}))
vi.mock("@/hooks/workspace/use-workspace-runtime", () => ({
  useWorkspaceRuntimeActions: () => ({ openFilePreview: vi.fn() }),
}))
vi.mock("@/hooks/use-directory-picker", () => ({
  useDirectoryPicker: () => ({ pick: vi.fn(), dialog: null }),
}))
vi.mock("@/components/layout/sidebar/agent-launch", () => ({
  FORM_ROW: "",
  AgentLaunchShelfContent: () => null,
}))
vi.mock("./thread-workspace-tabs", () => ({
  startExpertThread: vi.fn(),
  openExpertTab: vi.fn(),
}))

/** `expert.runtimeList` 里这位专家的运行设置。 */
let runtime = {}
let name = "Dev"
let modified = 1

async function open() {
  const view = render(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <ExpertEditor id="dev" onDeleted={() => {}} />
    </NextIntlClientProvider>
  )
  const input = (await screen.findByRole("textbox", {
    name: "Name",
  })) as HTMLInputElement
  return Object.assign(input, { unmount: view.unmount })
}

const button = (label: string | RegExp) =>
  screen.getByRole("button", { name: label })
const openTab = (label: RegExp) =>
  fireEvent.mouseDown(screen.getByRole("tab", { name: label }))
const paramsOf = (method: string) =>
  operation.mock.calls
    .map(([call]) => call)
    .filter((call) => call.method === method)
    .map((call) => call.params)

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
  runtime = {}
  operation.mockReset().mockImplementation(async ({ method }) => ({
    ok: true,
    result:
      method === "expert.asset"
        ? "text"
        : method === "expert.memoryList"
          ? []
          : method === "expert.runtimeList"
            ? {
                experts: [
                  {
                    id: "dev",
                    name,
                    config: { agent: "pi" },
                    globalConfig: null,
                    localOverride: null,
                    ...runtime,
                  },
                ],
                default: { agent: "pi" },
              }
            : {
                home: "/h",
                experts: [
                  {
                    id: "dev",
                    expert: {
                      name,
                      prompt: "dev",
                      skills: ["big"],
                      mcp: [],
                      plugins: [],
                    },
                    promptText: "",
                    modified,
                    error: null,
                    issues: [],
                  },
                ],
                skills: [
                  {
                    id: "big",
                    description: null,
                    version: "1.2.0",
                    modified: Date.UTC(2026, 0, 5),
                  },
                  {
                    id: "small",
                    description: "Tiny",
                    version: null,
                    modified: null,
                  },
                ],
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

    fireEvent.click(screen.getByRole("button", { name: "Discard" }))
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
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull()
    openTab(/Abilities/)
    expect(screen.queryByRole("button", { name: /Remove|Add/ })).toBeNull()
    fireEvent.click(button("big"))
    expect(await screen.findByText(/big is not synced.*too large/)).toBeTruthy()
  })

  it("shows the versions of the Agent and of each ability", async () => {
    await open()
    await screen.findByText("Pi 0.44.0 (default)")
    openTab(/Abilities/)
    screen.getByText("v1.2.0 · 01/05/2026")
  })

  it("keeps unsaved edits when the tab is left and reopened, and saves abilities", async () => {
    const first = await open()
    openTab(/Abilities/)
    fireEvent.click(button("Remove big"))
    first.unmount()

    await open()
    expect(screen.getByText("Unsaved changes")).toBeTruthy()
    fireEvent.click(button("Save"))
    await waitFor(() =>
      expect(screen.queryByText("Unsaved changes")).toBeNull()
    )
    expect(paramsOf("expert.save")).toEqual([
      expect.objectContaining({
        id: "dev",
        promptText: null,
        expert: expect.objectContaining({ skills: [] }),
      }),
    ])
    expect(paramsOf("expert.runtimeSave")).toEqual([])
  })

  it("shows the run settings in force, and drops this device's own when applied to all", async () => {
    runtime = {
      config: { agent: "claude" },
      globalConfig: { defaultTarget: { kind: "globalDefault" } },
      localOverride: { agent: "claude" },
    }
    await open()
    fireEvent.click(await screen.findByRole("button", { name: /^Claude Code/ }))
    const pick = (label: string, option: string) => {
      fireEvent.keyDown(screen.getByRole("combobox", { name: label }), {
        key: "ArrowDown",
      })
      fireEvent.click(screen.getByRole("option", { name: option }))
    }
    const shown = (label: string) =>
      screen.getByRole("combobox", { name: label }).textContent
    await waitFor(() => expect(shown("Agent")).toBe("Claude Code"))
    expect(shown("Apply to")).toBe("This device only")
    // 这台设备没单独设目录，用的是共用的那份
    expect(shown("Directory")).toBe("Default (Home directory)")
    expect(screen.queryByText("Unsaved changes")).toBeNull()

    pick("Apply to", "All devices")
    // 没保存也照着显示
    expect(screen.getByText("Pi 0.44.0 (default)")).toBeTruthy()
    expect(shown("Agent")).toBe("Default (Pi)")
    expect(shown("Directory")).toBe("Home directory")
    fireEvent.click(button("Save"))
    await waitFor(() =>
      expect(paramsOf("expert.runtimeClearLocal")).toEqual([{ expert: "dev" }])
    )
    expect(paramsOf("expert.runtimeSave")).toEqual([
      {
        expert: "dev",
        scope: "global",
        defaultTarget: { kind: "globalDefault" },
      },
    ])
  })
})
