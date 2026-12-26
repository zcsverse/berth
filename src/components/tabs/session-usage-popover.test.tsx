import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, expect, it, vi } from "vitest"
import messages from "@/i18n/messages/zh-CN.json"
import type { SessionUsage } from "@/lib/transport/usage"
import { SessionUsagePopover } from "./session-usage-popover"

const api = vi.hoisted(() => ({
  readSessionUsage: vi.fn(),
  readAccountUsage: vi.fn(),
}))
vi.mock("@/lib/transport/usage", async (original) => ({
  ...(await original<object>()),
  ...api,
}))

const usage: SessionUsage = {
  agentId: "claude",
  provider: null,
  accountKnown: true,
  model: "claude-opus-5-6",
  context: 198_000,
  window: 1_000_000,
  compactPercent: 49,
  requests: 62,
  total: { input: 0, output: 100, cacheRead: 95, cacheWrite: 5 },
  compactions: 1,
  tools: [
    { name: "Bash", calls: 32, tokens: 900, largest: 5, largestCall: "ls" },
  ],
}
const account = (subject: string, label: string, percent: number) => ({
  subject,
  label,
  providerId: subject.startsWith("provider:") ? 3 : null,
  status: "ready",
  windows: [{ id: "w", label: "5h", usedPercent: percent }],
  diagnostics: [],
})

const open = (over: Partial<SessionUsage>, terminalId = "t1") => {
  api.readSessionUsage.mockResolvedValue({ ...usage, ...over })
  render(
    <NextIntlClientProvider locale="zh-CN" messages={messages}>
      <SessionUsagePopover
        tabId="tab"
        terminalId={terminalId}
        onClose={() => {}}
      />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  api.readAccountUsage.mockResolvedValue([
    account("claude", "Claude", 15),
    account("provider:3", "Deepseek", 77),
  ])
})

it("shows the compact window apart from the model limit, and the login's own quota", async () => {
  open({})
  expect(await screen.findByText("19%")).toBeTruthy()
  expect(screen.getByText("49%")).toBeTruthy()
  expect(screen.getByText("95%")).toBeTruthy()
  expect(await screen.findByText("15%")).toBeTruthy()
  expect(screen.queryByText("77%")).toBeNull()
})

it("shows the quota of the API the session runs on", async () => {
  open({ provider: "Deepseek" })
  expect(await screen.findByText("77%")).toBeTruthy()
  expect(screen.queryByText("15%")).toBeNull()
})

it("gives no percentage when the limit is unknown", async () => {
  open({ window: null, compactPercent: null, accountKnown: false })
  expect(await screen.findByText(/上下文 19.8万|上下文 198K/)).toBeTruthy()
  expect(screen.queryByText("19%")).toBeNull()
  expect(screen.queryByText("自己的登录")).toBeNull()
})
