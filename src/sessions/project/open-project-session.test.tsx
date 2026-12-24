import { renderHook } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useStatusBarLaunchStore } from "@/stores/agent-launch-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"

const mocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  launchbar: vi.fn(),
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}))
vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
vi.mock("@/lib/notify", () => ({ toast: mocks.toast }))
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  resolveProjectAgentSession: mocks.resolve,
}))
vi.mock("@/lib/transport/launchbar", () => ({ launchbar: mocks.launchbar }))
vi.mock("@/hooks/use-agent-profiles", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-agent-profiles")>()),
  useAgentProfiles: () => ({
    agents: [{ id: "claude", projectType: "claude_code" }],
  }),
}))

import { useOpenProjectSession } from "./open-project-session"

const session = { agent: "claude", sessionId: "s1", cwd: "/repo/", title: "t" }
const launchbarWith = (items: object[]) => ({
  type: "file",
  file: { config: { version: 1, items }, diagnostics: [] },
})

beforeEach(() => {
  vi.clearAllMocks()
  useStatusBarLaunchStore.getState().closeLaunchShelf()
  useAppWorkspaceStore.setState({
    activeFolderId: 7,
    allFolders: [{ id: 7, path: "/repo" }],
  } as never)
  mocks.launchbar.mockResolvedValue(
    launchbarWith([{ id: "session", optionsFrom: "projectSessions" }])
  )
  mocks.resolve.mockResolvedValue({
    deleted: false,
    sourceAvailable: true,
    conversation: { id: 1, folder_id: 7, title: "Fix login" },
  })
})

const open = (onUnavailable?: () => void) =>
  renderHook(() => useOpenProjectSession(7)).result.current(
    session,
    onUnavailable
  )

describe("useOpenProjectSession", () => {
  it("opens the launch shelf with the session preselected", async () => {
    await open()
    expect(useStatusBarLaunchStore.getState()).toMatchObject({
      launchOpen: true,
      activeLaunchAgentId: "claude",
      launchPreset: {
        folderId: 7,
        workingDirectory: "/repo",
        session: { id: "s1", title: "Fix login" },
      },
    })
  })

  it("says why when the plugin declares no session item", async () => {
    mocks.launchbar.mockResolvedValue(launchbarWith([{ id: "model" }]))
    await open()
    expect(mocks.toast).toHaveBeenCalledWith("cannotOpenAgent")
    expect(useStatusBarLaunchStore.getState().launchOpen).toBe(false)
  })

  it("falls back to the caller (task snapshot) when the source is gone", async () => {
    mocks.resolve.mockResolvedValue({
      deleted: false,
      sourceAvailable: false,
      conversation: { id: 1, folder_id: 7, title: null },
    })
    const fallback = vi.fn()
    await open(fallback)
    expect(fallback).toHaveBeenCalledOnce()
    expect(mocks.toast.error).not.toHaveBeenCalled()
    expect(useStatusBarLaunchStore.getState().launchOpen).toBe(false)
  })
})
