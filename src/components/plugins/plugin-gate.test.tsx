import { act, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import messages from "@/i18n/messages/zh-CN.json"
import type { PluginProblem } from "@/lib/plugins/plugin-views"

const mocks = vi.hoisted(() => ({
  device: 3,
  problem: null as unknown,
  lines: new Set<() => void>(),
}))
vi.mock("@/contexts/active-folder-context", () => ({
  useActiveFolder: () => ({ activeFolder: { id: -3000007, path: "x" } }),
}))
vi.mock("@/lib/transport/device", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  watchDeviceLines: (watcher: () => void) => {
    mocks.lines.add(watcher)
    return () => mocks.lines.delete(watcher)
  },
}))
vi.mock("@/lib/plugins/plugin-views", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  pluginDevice: () => mocks.device,
  findPluginProblem: async () => mocks.problem as PluginProblem | null,
}))

const { PluginGate } = await import("./plugin-gate")

const show = () =>
  render(
    <NextIntlClientProvider locale="zh-CN" messages={messages}>
      <PluginGate plugin="gh">
        <input aria-label="page" />
      </PluginGate>
    </NextIntlClientProvider>
  )
const lineChanged = async (problem: PluginProblem | null) => {
  mocks.problem = problem
  await act(async () => mocks.lines.forEach((watcher) => watcher()))
}

beforeEach(() => {
  mocks.device = 3
  mocks.problem = null
})

describe("PluginGate", () => {
  it("shows the page at once when it runs on this device", () => {
    mocks.device = 0
    show()
    expect(screen.getByLabelText("page")).toBeTruthy()
  })

  it("opens by itself once the device is ready, and keeps the page through a disconnect", async () => {
    mocks.problem = { kind: "missing", device: 3 }
    show()
    expect(await screen.findByText(/未安装此插件/)).toBeTruthy()
    expect(screen.queryByLabelText("page")).toBeNull()

    await lineChanged(null)
    const page = screen.getByLabelText<HTMLInputElement>("page")
    page.value = "draft"
    await lineChanged({ kind: "offline", device: 3 })
    expect(screen.getByText(/离线/)).toBeTruthy()
    expect(page.closest(".hidden")).toBeTruthy()

    await lineChanged(null)
    expect(screen.queryByText(/离线/)).toBeNull()
    expect(screen.getByLabelText<HTMLInputElement>("page").value).toBe("draft")
    expect(page.closest(".hidden")).toBeNull()
  })
})
