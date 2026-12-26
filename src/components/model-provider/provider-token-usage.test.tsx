import { render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, expect, it, vi } from "vitest"
import { ProviderTokenUsage } from "@/components/model-provider/provider-token-usage"
import messages from "@/i18n/messages/zh-CN.json"

const read = vi.hoisted(() => vi.fn())
vi.mock("@/lib/transport/usage", () => ({ readProviderTokenUsage: read }))

const report = (days: number, tokens: number) => ({
  providerKey: "login:x",
  days,
  summary: {
    requests: tokens ? 1 : 0,
    inputTokens: tokens,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    totalTokens: tokens,
    avgTtftMs: 0,
  },
  daily: [],
  byModel: [],
  recent: [],
})

const show = () =>
  render(
    <NextIntlClientProvider locale="zh-CN" messages={messages}>
      <ProviderTokenUsage providerKey="login:x" />
    </NextIntlClientProvider>
  )

beforeEach(() => read.mockReset())

it("近 7 天没用过但更早有记录时仍显示面板", async () => {
  read.mockImplementation(async (_key: string, days: number) =>
    report(days, days === 30 ? 1234 : 0)
  )
  show()
  expect(await screen.findByText("Token 用量")).toBeInTheDocument()
})

it("从没有记录时不显示", async () => {
  read.mockImplementation(async (_key: string, days: number) => report(days, 0))
  const { container } = show()
  await waitFor(() => expect(read).toHaveBeenCalledWith("login:x", 30))
  expect(container).toBeEmptyDOMElement()
})
