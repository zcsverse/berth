import { act, cleanup, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { RelativeAge } from "./relative-age"

function setDocumentHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", {
    configurable: true,
    value: hidden,
  })
}

describe("RelativeAge", () => {
  afterEach(() => {
    cleanup()
    setDocumentHidden(false)
    vi.useRealTimers()
  })

  it("每秒局部刷新相对时间，在页面隐藏时暂停并在恢复可见时立即刷新", () => {
    vi.useFakeTimers()
    const base = new Date("2026-12-17T08:00:00Z").getTime()
    vi.setSystemTime(base)
    setDocumentHidden(false)

    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <RelativeAge at={base - 4000} />
      </NextIntlClientProvider>
    )

    expect(screen.getByText(en.Folder.devicesPanel.age.justNow)).toBeVisible()

    // 前进 3 秒（总计 7 秒），从 justNow 变为 7s ago
    act(() => {
      vi.advanceTimersByTime(3000)
    })
    expect(screen.getByText("7s ago")).toBeVisible()

    // 切到后台隐藏：前进 10 秒也不刷新
    setDocumentHidden(true)
    act(() => {
      vi.advanceTimersByTime(10_000)
    })
    expect(screen.getByText("7s ago")).toBeVisible()

    // 切回可见：visibilitychange 立即同步最新时间（17s ago）
    setDocumentHidden(false)
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
    expect(screen.getByText("17s ago")).toBeVisible()
  })
})
