import { beforeEach, describe, expect, it, vi } from "vitest"

const api = vi.hoisted(() => ({
  threads: [] as unknown[],
  create: vi.fn(),
}))
vi.mock("@/lib/agent/berth-group", async (original) => ({
  ...(await original<object>()),
  listGlobalThreads: async () => ({
    ok: true,
    result: { threads: api.threads },
  }),
  getGlobalDefaultDir: async () => ({
    ok: true,
    result: { configured: null, resolved: "/home/me" },
  }),
  createGlobalThread: (...args: unknown[]) => api.create(...args),
}))

import type { WorkspaceTarget } from "@/lib/agent/berth-group"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"
import {
  resetWorkspaceLayoutStore,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store"
import "@/lib/workspace/workspace-runtime"
import { useExpertRuntimeStore } from "./expert-runtime-store"
import {
  closeThreadTab,
  openThreadTab,
  startExpertThread,
} from "./thread-workspace-tabs"

function setup(
  expertTarget: WorkspaceTarget | null,
  defaultTarget: WorkspaceTarget | null,
  activeFolderId: number | null = 1
) {
  useAppWorkspaceStore.setState({
    activeFolderId,
    allFolders: [
      { id: 1, name: "repo", path: "/repo", kind: "regular" },
      { id: 2, name: "paper", path: "/paper", kind: "regular" },
    ] as never,
  })
  useExpertRuntimeStore.setState({
    globalEntries: [
      {
        id: "dev",
        name: "Dev",
        config: { agent: "x", defaultTarget: expertTarget },
      },
    ] as never,
    defaultConfig: { agent: "x", defaultTarget },
  })
}

beforeEach(() => {
  api.threads = []
  api.create.mockReset()
  api.create.mockImplementation(async (name: string) => ({
    ok: true,
    result: { name },
  }))
  resetWorkspaceLayoutStore()
  useWorkspaceFileStore.setState({ fileTabs: [], activeFileTabId: null })
  useAppUiStore.setState({ auxPanelOpen: false })
  setup(null, null)
})

const tabs = () => useWorkspaceFileStore.getState().fileTabs

describe("openThreadTab", () => {
  it("keeps every expert conversation in one tab in the aux panel", () => {
    openThreadTab("expert-dev-1", "Fix", "dev")
    expect(useAppUiStore.getState().auxPanelOpen).toBe(true)
    expect(useWorkspaceLayoutStore.getState().activePane).toBe("conversation")
    openThreadTab("expert-qa-1", "Check")
    expect(tabs()).toMatchObject([
      { kind: "expert-chat", threadName: "expert-qa-1", expertId: "qa" },
    ])
    // 删掉别的对话不关它，删掉正看着的才关
    closeThreadTab("expert-dev-1")
    expect(tabs()).toHaveLength(1)
    closeThreadTab("expert-qa-1")
    expect(tabs()).toHaveLength(0)
  })

  it("opens each group in the reading area", () => {
    openThreadTab("group-1", "A")
    openThreadTab("group-2", "B")
    expect(tabs().map((tab) => tab.kind)).toEqual(["thread", "thread"])
    expect(useWorkspaceLayoutStore.getState().activePane).toBe("files")
    expect(useAppUiStore.getState().auxPanelOpen).toBe(false)
  })
})

describe("startExpertThread", () => {
  it.each([
    ["current project", null, null, 1, "/repo"],
    ["the expert's own", { kind: "project", name: "paper" }, null, 1, "/paper"],
    ["default directory", null, { kind: "globalDefault" }, 1, "/home/me"],
    ["home, by its own choice", { kind: "globalDefault" }, null, 1, "/home/me"],
    ["no project", null, null, null, "/home/me"],
  ] as const)("runs in %s", async (_, own, fallback, folder, cwd) => {
    setup(own, fallback, folder)
    await startExpertThread("dev")
    expect(api.create).toHaveBeenCalledWith(
      expect.stringMatching(/^expert-dev-/),
      "Dev",
      cwd
    )
  })

  it("reuses a conversation nobody has spoken in, in the same directory", async () => {
    const blank = { title: "Dev", members: [], expert: null, updatedAt: null }
    api.threads = [
      { ...blank, name: "expert-dev-other", cwd: "/paper" },
      { ...blank, name: "expert-dev-here", cwd: "/repo" },
    ]
    await startExpertThread("dev")
    expect(api.create).not.toHaveBeenCalled()
    expect(tabs()).toMatchObject([{ threadName: "expert-dev-here" }])
  })
})
