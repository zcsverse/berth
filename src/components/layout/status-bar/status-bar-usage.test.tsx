import { fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"
import enMessages from "@/i18n/messages/en.json"

const readAccountUsageMock = vi.hoisted(() => vi.fn())
const readSharedMock = vi.hoisted(() => vi.fn())
const subscribeUpdatedMock = vi.hoisted(() => vi.fn())
const subscribeChangedMock = vi.hoisted(() => vi.fn())
vi.mock("@/lib/transport/usage", () => ({
  readAccountUsage: readAccountUsageMock,
  readSharedAccountUsage: readSharedMock,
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

import {
  nextBalanceBases,
  StatusBarUsage,
} from "@/components/layout/status-bar/status-bar-usage"

const ringPercent = () =>
  document.querySelector("[data-usage-ring]")?.getAttribute("data-percent")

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
    readSharedMock.mockReset().mockResolvedValue([])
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
      const trigger = screen.getByRole("button", { name: /^Account usage/ })
      // 图标外套圆环、不写字，0% 也照常显示；名称、数字与倒计时在悬停提示里
      expect(trigger.querySelectorAll("[data-usage-ring]")).toHaveLength(2)
      expect(trigger.textContent).not.toContain("%")
      const withTooltip = trigger.querySelector('[title*="codex · 7d 71%"]')
      expect(withTooltip?.getAttribute("title")).toContain("3h")
      expect(trigger.querySelector('[title*="grok · 7d 0%"]')).not.toBeNull()
    })
  })

  it("其他设备上的账号只在弹层里列，标明设备", async () => {
    const state = (subject: string, usedPercent: number) => ({
      subject,
      status: "ready",
      windows: [{ id: "session", label: "5h", usedPercent }],
      diagnostics: [],
      updatedAt: Date.now(),
    })
    readAccountUsageMock.mockResolvedValue([state("claude", 10)])
    readSharedMock.mockResolvedValue([
      { ...state("claude", 10), device: "laptop", own: true },
      { ...state("claude", 64), device: "macmini", own: false },
    ])
    renderUsage()
    const trigger = await screen.findByRole("button", {
      name: /^Account usage/,
    })
    expect(trigger.querySelectorAll("[data-usage-ring]")).toHaveLength(1)
    fireEvent.click(trigger)
    const others = await vi.waitFor(() => {
      const found = document.querySelector("[data-berth-status-usage-others]")
      expect(found).not.toBeNull()
      return found!
    })
    expect(others.textContent).toContain("macmini")
    expect(others.textContent).toContain("64%")
    expect(others.textContent).not.toContain("laptop")
  })

  it("达到 75% 标红", async () => {
    readAccountUsageMock.mockResolvedValue(
      [74, 75].map((usedPercent, index) => ({
        subject: `agent${index}`,
        status: "ready",
        planType: null,
        windows: [{ id: "session", label: "5h", usedPercent }],
        diagnostics: [],
      }))
    )
    renderUsage()
    const ring = (item: HTMLElement) =>
      item.querySelector("[data-usage-ring]")?.getAttribute("data-usage-ring")
    expect(ring(await screen.findByRole("img", { name: /75%/ }))).toBe(
      "destructive"
    )
    expect(ring(screen.getByRole("img", { name: /74%/ }))).toBe("warning")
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
      expect(
        screen.getByRole("button", { name: /^Account usage/ })
      ).toBeDefined()
    })

    const trigger = screen.getByRole("button", { name: /^Account usage/ })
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
      const trigger = screen.getByRole("button", { name: /^Account usage/ })
      expect(trigger.querySelector('[title*="55%"]')).not.toBeNull()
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
    const trigger = screen.getByRole("button", { name: /^Account usage/ })
    fireEvent.click(trigger)
    const refreshBtn = document.querySelector(
      "[data-berth-status-usage-refresh]"
    ) as HTMLElement
    expect(refreshBtn).not.toBeNull()
    fireEvent.click(refreshBtn)

    // SWR 容错：依然保留 55% 的进度条，而不是把触发器打成红警叹号
    await vi.waitFor(() => {
      expect(trigger.querySelector('[title*="55%"]')).not.toBeNull()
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

  it("充值后满额从新余额重新算起，小幅回升不算充值", () => {
    const read = (remaining: number) => [
      {
        subject: "provider:12",
        status: "ready" as const,
        windows: [{ id: "balance", label: "Balance", remaining, unit: "CNY" }],
        diagnostics: [],
      },
    ]
    const at = (...values: number[]) =>
      values.reduce(
        (bases, value) => nextBalanceBases(bases, read(value)),
        {} as ReturnType<typeof nextBalanceBases>
      )["provider:12:CNY"].base
    expect(at(100, 40)).toBe(100)
    expect(at(100, 40, 41)).toBe(100)
    expect(at(100, 40, 60)).toBe(60)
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
      const trigger = screen.getByRole("button", { name: /^Account usage/ })
      // 与订阅账号一样只有圆环，名称与余额在悬停提示里；第一次读到的余额算满额
      expect(trigger.textContent).toBe("Account usage")
      expect(ringPercent()).toBe("0")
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
      const trigger = screen.getByRole("button", { name: /^Account usage/ })
      expect(
        trigger.querySelector('[title="DeepSeek · 38 CNY"]')
      ).not.toBeNull()
      // 42.5 → 38，用掉约 11%
      expect(ringPercent()).toBe("11")
    })
  })
})
