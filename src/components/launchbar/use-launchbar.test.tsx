import { act, renderHook, waitFor } from "@testing-library/react"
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
  logins: [] as { agentId: string; loginId: string; label: string }[],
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

vi.mock("@/sessions/project/use-project-agent-sessions", () => ({
  useProjectAgentSessions: () => mocks.projectSessions,
}))

vi.mock("@/lib/transport/launchbar", () => ({
  launchbar: (...args: unknown[]) => mocks.loadLaunchbarFile(...args),
}))

vi.mock("@/lib/api", () => ({
  listModelProviders: vi.fn(() => Promise.resolve([])),
}))

vi.mock("@/lib/model-provider", () => ({
  fetchLoginModels: vi.fn((_: string, id: string) =>
    Promise.resolve({ models: id === "xai" ? [{ id: "xai/grok" }] : [] })
  ),
  isProviderVisibleForLaunchbar: () => false,
  launchModelOptions: () => [],
  listLoginCards: vi.fn(() => Promise.resolve(mocks.logins)),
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

describe("useLaunchbar editing a saved config", () => {
  it("starts from the saved config, not the last launch, and leaves the last launch alone", async () => {
    vi.useRealTimers()
    mocks.logins = ["chatgpt", "xai"].map((loginId) => ({
      agentId: "claude",
      loginId,
      label: loginId,
    }))
    mocks.loadLaunchbarFile.mockResolvedValue({
      type: "file",
      file: {
        config: {
          version: 1,
          items: [
            {
              id: "effort",
              component: "select",
              label: "Effort",
              options: ["low", "high", "max"].map((value) => ({
                value,
                label: value,
              })),
            },
            {
              id: "provider",
              component: "select",
              label: "Provider",
              optionsFrom: "providerVendor",
              protocols: ["claude"],
            },
            {
              id: "model",
              component: "select",
              label: "Model",
              optionsFrom: "providerModels",
            },
          ],
        },
        diagnostics: [],
      },
    })
    const lastLaunch = JSON.stringify({ effort: "low" })
    localStorage.setItem("berth:launchbar-values:claude", lastLaunch)
    const { result } = renderHook(() =>
      useLaunchbar({
        workingDirectory: "/",
        agentId: "claude",
        saved: {
          inputs: { effort: "max", model: "xai/grok" },
          model: "xai/grok",
        },
      })
    )
    const expected = {
      agentLaunchInputs: { effort: "max", model: "xai/grok" },
      providerId: null,
      modelId: "xai/grok",
    }
    await waitFor(() => expect(result.current.binding.vendor).toBe("login:xai"))
    expect(result.current.choice).toEqual(expected)
    // 模型目录里没有它也照样列出来
    expect(
      result.current.renderedItems?.find((item) => item.id === "model")?.options
    ).toEqual([{ value: "xai/grok", label: "xai/grok" }])

    act(() => result.current.handleValueChange("effort", "high"))
    expect(result.current.choice?.agentLaunchInputs.effort).toBe("high")
    expect(result.current.choice?.modelId).toBe("xai/grok")
    expect(localStorage.getItem("berth:launchbar-values:claude")).toBe(
      lastLaunch
    )
    expect(localStorage.getItem("berth:launchbar-model-pref:claude")).toBeNull()
  })
})
