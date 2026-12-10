import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"
import enMessages from "@/i18n/messages/en.json"

const readAccountUsageMock = vi.hoisted(() => vi.fn())
const subscribeUpdatedMock = vi.hoisted(() => vi.fn())
const subscribeChangedMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/transport/usage", () => ({
  readAccountUsage: readAccountUsageMock,
  subscribeProviderUsageUpdated: subscribeUpdatedMock,
  subscribeProviderUsageChanged: subscribeChangedMock,
}))

vi.mock("@/hooks/use-agent-profiles", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/use-agent-profiles")>()),
  useAgentProfilesStore: (
    selector: (state: {
      byDevice: Record<number, { agents: unknown[] }>
    }) => unknown
  ) => selector({ byDevice: { 0: { agents: [] } } }),
  useAgentProfile: () => undefined,
}))

import { StatusBarUsage } from "@/components/layout/status-bar/status-bar-usage"

function renderUsage() {
  return render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <StatusBarUsage />
    </NextIntlClientProvider>
  )
}

describe("StatusBarUsage", () => {
  beforeEach(() => {
    window.localStorage.clear()
    readAccountUsageMock.mockReset()
    subscribeUpdatedMock.mockReset().mockResolvedValue(() => {})
    subscribeChangedMock.mockReset().mockResolvedValue(() => {})
  })

  it("renders nothing when all agents are missing (not signed in)", async () => {
    readAccountUsageMock.mockResolvedValue([
      { subject: "codex", status: "missing", windows: [], diagnostics: [] },
    ])
    const { container } = renderUsage()
    // 等 useEffect 的首查完成
    await vi.waitFor(() => expect(readAccountUsageMock).toHaveBeenCalled())
    expect(
      container.querySelector("[data-berth-status-usage-trigger]")
    ).toBeNull()
  })

  it("renders a badge with max window percent, countdown, and 0% accounts", async () => {
    const future = Date.now() + 3 * 3_600_000 + 30 * 60_000
    readAccountUsageMock.mockResolvedValue([
      {
        subject: "codex",
        status: "ready",
        planType: null,
        windows: [
          { id: "session", label: "5h", usedPercent: 42 },
          { id: "weekly", label: "7d", usedPercent: 71, resetsAt: future },
        ],
        diagnostics: [],
      },
      {
        subject: "grok",
        status: "ready",
        planType: null,
        windows: [{ id: "weekly", label: "7d", usedPercent: 0 }],
        diagnostics: [],
      },
    ])
    renderUsage()
    await vi.waitFor(() => {
      const trigger = screen.getByLabelText("Account usage")
      // 徽章形态:图标 + 迷你进度条 + 百分比；0% 也照常显示；名字与倒计时放在悬停提示和弹层里
      expect(trigger.textContent).toContain("71%")
      expect(trigger.textContent).not.toContain("3h")
      expect(trigger.textContent).toContain("0%")
      expect(trigger.textContent).not.toContain("codex")
      expect(trigger.textContent).not.toContain("grok")
      const withTooltip = trigger.querySelector('[title*="codex · 7d 71%"]')
      expect(withTooltip?.getAttribute("title")).toContain("3h")
      const bar = trigger.querySelector("[data-usage-bar], .h-\\[6px\\]")
      expect(bar).not.toBeNull()
    })
  })

  it("opens popover with detailed agent usage info and no jump buttons", async () => {
    const { fireEvent } = await import("@testing-library/react")
    readAccountUsageMock.mockResolvedValue([
      {
        subject: "codex",
        status: "ready",
        planType: "Pro",
        windows: [{ id: "session", label: "5h", usedPercent: 40 }],
        diagnostics: [],
      },
      {
        subject: "gemini",
        status: "missing",
        planType: null,
        windows: [],
        diagnostics: [],
      },
    ])
    renderUsage()
    await vi.waitFor(() => {
      expect(screen.getByLabelText("Account usage")).toBeDefined()
    })

    const trigger = screen.getByLabelText("Account usage")
    fireEvent.click(trigger)

    // 弹层已展开，检查详细信息
    const content = document.querySelector("[data-berth-status-usage-content]")
    expect(content).not.toBeNull()
    // 渲染了就绪的 codex 详细窗口与信息
    expect(content?.textContent).toContain("codex")
    expect(content?.textContent).toContain("5h")
    expect(content?.textContent).toContain("40%")

    // 验证：未登录的 gemini 不被打扰渲染进用量列表
    expect(content?.textContent).not.toContain("gemini")

    // 验证：不包含多余的管理跳转按钮或双选项控制器
    expect(screen.queryByText("Manage Agents & Providers")).toBeNull()
    expect(screen.queryByText("Compact")).toBeNull()
  })

  it("retains previous window values under SWR when a transient error occurs", async () => {
    const { fireEvent } = await import("@testing-library/react")
    readAccountUsageMock.mockResolvedValueOnce([
      {
        subject: "grok",
        status: "ready",
        planType: "Super",
        windows: [{ id: "weekly", label: "7d", usedPercent: 55 }],
        diagnostics: [],
      },
    ])
    renderUsage()
    await vi.waitFor(() => {
      const trigger = screen.getByLabelText("Account usage")
      expect(trigger.textContent).toContain("55%")
    })

    // 发生网络故障，返回 error 状态
    readAccountUsageMock.mockResolvedValueOnce([
      {
        subject: "grok",
        status: "error",
        planType: null,
        windows: [],
        diagnostics: [
          { severity: "error", message: "error sending request for url" },
        ],
      },
    ])

    // 打开弹层后点击手动刷新按钮触发强刷
    const trigger = screen.getByLabelText("Account usage")
    fireEvent.click(trigger)
    const refreshBtn = document.querySelector(
      "[data-berth-status-usage-refresh]"
    ) as HTMLElement
    expect(refreshBtn).not.toBeNull()
    fireEvent.click(refreshBtn)

    // SWR 容错：依然保留 55% 的进度条，而不是把触发器打成红警叹号
    await vi.waitFor(() => {
      expect(trigger.textContent).toContain("55%")
      const content = document.querySelector(
        "[data-berth-status-usage-content]"
      )
      expect(content?.textContent).toContain("error sending request for url")
    })
  })

  it("throttles visibilitychange events within STALE_MS", async () => {
    readAccountUsageMock.mockResolvedValue([
      {
        subject: "codex",
        status: "ready",
        planType: null,
        windows: [{ id: "session", label: "5h", usedPercent: 30 }],
        diagnostics: [],
      },
    ])
    renderUsage()
    await vi.waitFor(() =>
      expect(readAccountUsageMock).toHaveBeenCalledTimes(1)
    )

    // 模拟切屏回来触发 visibilitychange
    const event = new Event("visibilitychange")
    Object.defineProperty(document, "visibilityState", {
      value: "visible",
      writable: true,
      configurable: true,
    })
    document.dispatchEvent(event)

    // 在保鲜期内，不应发起二次请求
    expect(readAccountUsageMock).toHaveBeenCalledTimes(1)
  })

  it("renders balance-only API provider usage with label and reacts to push events", async () => {
    const { act } = await import("@testing-library/react")
    let pushHandler: ((state: unknown) => void) | null = null
    subscribeUpdatedMock.mockImplementation(
      async (handler: (state: unknown) => void) => {
        pushHandler = handler
        return () => {}
      }
    )
    readAccountUsageMock.mockResolvedValue([
      {
        subject: "provider:12",
        label: "DeepSeek",
        providerId: 12,
        status: "ready",
        planType: null,
        windows: [
          { id: "balance", label: "Balance", remaining: 42.5, unit: "CNY" },
        ],
        diagnostics: [],
      },
    ])
    renderUsage()
    await vi.waitFor(() => {
      const trigger = screen.getByLabelText("Account usage")
      // 底栏不显示名字，只显示图标和余量；名字在 title 里
      expect(trigger.textContent).not.toContain("DeepSeek")
      expect(trigger.textContent).toContain("42.50 CNY")
      expect(
        trigger.querySelector('[title="DeepSeek · 42.50 CNY"]')
      ).not.toBeNull()
    })

    // 模拟设置页点击查余额后后端广播更新，状态栏毫秒级同步
    await act(async () => {
      pushHandler?.({
        subject: "provider:12",
        label: "DeepSeek",
        providerId: 12,
        status: "ready",
        planType: null,
        windows: [
          { id: "balance", label: "Balance", remaining: 38, unit: "CNY" },
        ],
        diagnostics: [],
      })
    })
    await vi.waitFor(() => {
      const trigger = screen.getByLabelText("Account usage")
      expect(trigger.textContent).toContain("38 CNY")
    })
  })
})
