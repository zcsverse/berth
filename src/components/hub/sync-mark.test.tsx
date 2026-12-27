import { render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it } from "vitest"
import { SyncMark } from "@/components/hub/sync-mark"
import messages from "@/i18n/messages/zh-CN.json"

const show = (props: Parameters<typeof SyncMark>[0]) =>
  render(
    <NextIntlClientProvider locale="zh-CN" messages={messages}>
      <SyncMark {...props} />
    </NextIntlClientProvider>
  )

describe("SyncMark", () => {
  it("已同步的不标，没同步成的给出原因，只在本机的单独标", () => {
    const { container, unmount } = show({})
    expect(container.innerHTML).toBe("")
    unmount()
    show({ problem: "太大" }).unmount()
    show({ problem: "太大", localOnly: true })
    expect(screen.getByRole("img").title).toBe("没有同步到 Hub：太大")
    show({ localOnly: true })
    expect(screen.getByTitle("仅本机")).toBeTruthy()
  })
})
