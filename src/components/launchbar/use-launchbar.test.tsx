import { act, renderHook } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  LAUNCHBAR_FOCUS_COOLDOWN_MS,
  useLaunchbar,
} from "@/components/launchbar/use-launchbar"

const mocks = vi.hoisted(() => ({
  loadLaunchbarFile: vi.fn(),
  refreshProfiles: vi.fn(() => Promise.resolve()),
  t: (key: string) => key,
  agents: [
    {
      id: "claude",
      name: "Claude",
      projectType: "claude_code",
      providerAgentType: "claude_code",
      providerApis: null,
    },
  ],
  runtimeActions: { openTranscriptTab: vi.fn() },
  projectSessions: {
    sessions: [],
    loading: false,
    error: null,
    refresh: vi.fn(),
  },
}))

vi.mock("next-intl", () => ({
  useTranslations: () => mocks.t,
}))

vi.mock("@/hooks/use-agent-profiles", () => ({
  useAgentProfiles: () => ({
    agents: mocks.agents,
    refresh: mocks.refreshProfiles,
  }),
}))

vi.mock("@/hooks/workspace/use-workspace-runtime", () => ({
  useWorkspaceRuntimeActions: () => mocks.runtimeActions,
}))

vi.mock("@/sessions/project/use-project-agent-sessions", () => ({
  useProjectAgentSessions: () => mocks.projectSessions,
}))

vi.mock("@/lib/transport/launchbar", () => ({
  launchbar: (...args: unknown[]) => mocks.loadLaunchbarFile(...args),
}))

vi.mock("@/lib/api", () => ({
  listModelProviders: vi.fn(() => Promise.resolve([])),
  resolveProjectAgentSession: vi.fn(),
}))

vi.mock("@/lib/model-provider", () => ({
  fetchLoginModels: vi.fn(() => Promise.resolve({ models: [] })),
  isProviderVisibleForLaunchbar: () => false,
  launchModelOptions: () => [],
  listLoginCards: vi.fn(() => Promise.resolve([])),
  modelUsableBy: () => true,
  providerDefaultApis: () => null,
  providerCatalogModels: () => [],
  splitLaunchModelValue: (v: string) => ({ model: v, group: null }),
}))

function okLaunchbarResponse() {
  return {
    type: "file" as const,
    file: {
      config: { items: [] },
      diagnostics: [],
    },
  }
}

beforeEach(() => {
  vi.useFakeTimers()
  mocks.loadLaunchbarFile.mockReset()
  mocks.refreshProfiles.mockReset().mockResolvedValue(undefined)
})

afterEach(() => {
  vi.useRealTimers()
})

describe("useLaunchbar focus/switch dedupe", () => {
  it("AC-010: 切换目录后紧接着触发 window focus 不产生重复 launchbar RPC，过冷却期后恢复刷新", async () => {
    let resolveFirst: ((value: unknown) => void) | null = null
    mocks.loadLaunchbarFile.mockImplementationOnce(
      () => new Promise((resolve) => (resolveFirst = resolve))
    )

    renderHook(() =>
      useLaunchbar({
        workingDirectory: "/repo/a",
        folderId: 1,
        agentId: "claude",
      })
    )

    // 首次挂载已发起 1 次请求（在途）
    expect(mocks.loadLaunchbarFile).toHaveBeenCalledTimes(1)

    // 在途期间触发 window focus，不应发出第 2 次请求
    await act(async () => {
      window.dispatchEvent(new Event("focus"))
    })
    expect(mocks.loadLaunchbarFile).toHaveBeenCalledTimes(1)

    // 首次请求返回成功
    await act(async () => {
      resolveFirst!(okLaunchbarResponse())
      await Promise.resolve()
    })

    // 冷却窗口（3000ms）内再次 focus，仍跳过
    mocks.loadLaunchbarFile.mockResolvedValue(okLaunchbarResponse())
    await act(async () => {
      vi.advanceTimersByTime(LAUNCHBAR_FOCUS_COOLDOWN_MS - 500)
      window.dispatchEvent(new Event("focus"))
      await Promise.resolve()
    })
    expect(mocks.loadLaunchbarFile).toHaveBeenCalledTimes(1)

    // 超过冷却窗口后触发 focus，正常刷新
    await act(async () => {
      vi.advanceTimersByTime(600)
      window.dispatchEvent(new Event("focus"))
      await Promise.resolve()
    })
    expect(mocks.loadLaunchbarFile).toHaveBeenCalledTimes(2)
  })
})
