import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import type { RemoteAccessStatus } from "@/lib/types"

const status: RemoteAccessStatus = {
  settings: {
    addresses: ["100.64.0.8"],
    certPath: "/certs/box.ts.net.crt",
    keyPath: "/certs/box.ts.net.key",
  },
  defaultPort: 7421,
  hasPassword: true,
  listening: ["100.64.0.8:7421"],
  hostnames: [],
  errors: [],
}

const update = vi.fn(async (settings: RemoteAccessStatus["settings"]) => ({
  ...status,
  settings,
  listening: settings.addresses.map((a) => `${a}:7421`),
}))

vi.mock("@/lib/api", () => ({
  getRemoteAccess: async () => status,
  updateRemoteAccess: (...args: [RemoteAccessStatus["settings"]]) =>
    update(...args),
}))
vi.mock("@/lib/notify", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { RemoteAccessSettingsSection } from "./remote-access-settings"

describe("RemoteAccessSettingsSection", () => {
  it("a typed address is saved and listed", async () => {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <RemoteAccessSettingsSection />
      </NextIntlClientProvider>
    )
    expect(await screen.findByText("https://100.64.0.8:7421/")).toBeDefined()

    const inputs = screen.getAllByRole("textbox", { name: "Listen addresses" })
    expect(inputs).toHaveLength(2)
    await userEvent.type(inputs[1], "100.0.0.1{Enter}")
    expect(update).toHaveBeenCalledWith(
      { ...status.settings, addresses: ["100.64.0.8", "100.0.0.1"] },
      undefined
    )
    expect(await screen.findByText("https://100.0.0.1:7421/")).toBeDefined()
  })

  it("lists the certificate's host names instead of bare addresses", async () => {
    // 两个地址同端口：按主机名只列一条
    update.mockResolvedValueOnce({
      ...status,
      listening: ["100.64.0.8:7421", "100.0.0.1:7421"],
      hostnames: ["box.ts.net"],
    })
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <RemoteAccessSettingsSection />
      </NextIntlClientProvider>
    )
    const key = await screen.findByRole("textbox", {
      name: "Private key file (PEM)",
    })
    await userEvent.clear(key)
    await userEvent.type(key, "/certs/new.key{Enter}")
    expect(update).toHaveBeenLastCalledWith(
      { ...status.settings, keyPath: "/certs/new.key" },
      undefined
    )
    expect(await screen.findAllByText("https://box.ts.net:7421/")).toHaveLength(
      1
    )
  })
})
