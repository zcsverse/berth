import { render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import type { RemoteAccessStatus } from "@/lib/types"

const baseStatus: RemoteAccessStatus = {
  settings: {
    enabled: true,
    addresses: ["100.64.0.8"],
    certPath: "/certs/box.ts.net.crt",
    keyPath: "/certs/box.ts.net.key",
  },
  defaultPort: 7421,
  hasPassword: true,
  tlsEnabled: true,
  listening: ["100.64.0.8:7421"],
  hostnames: [],
  errors: [],
  interfaces: [
    { ip: "100.64.0.8", name: "tailscale0", kind: "tailscale" },
    { ip: "192.168.1.20", name: "eth0", kind: "lan" },
    { ip: "0.0.0.0", name: "all", kind: "all" },
  ],
  publicHttpWarning: false,
  sessions: [
    {
      id: "sess-1",
      deviceName: "iPhone · Safari",
      remoteIp: "100.64.0.9",
      createdAt: "2026-12-07T01:00:00Z",
      lastActiveAt: "2026-12-07T02:00:00Z",
      expiresAt: "2027-12-07T01:00:00Z",
    },
  ],
}

let currentStatus: RemoteAccessStatus = baseStatus

const update = vi.fn(async (settings: RemoteAccessStatus["settings"]) => ({
  ...currentStatus,
  settings,
  tlsEnabled: Boolean(settings.certPath && settings.keyPath),
  listening: settings.addresses.map((a) => `${a}:7421`),
}))

const createPairing = vi.fn(async () => ({
  token: "test-token-123",
  expiresAt: "2026-12-07T02:15:00Z",
  urls: ["http://100.64.0.8:7421/__berth/pair?token=test-token-123"],
}))

const revokeSession = vi.fn(async () => true)
const revokeAll = vi.fn(async () => 1)

vi.mock("@/lib/api", () => ({
  getRemoteAccess: async () => currentStatus,
  updateRemoteAccess: (...args: [RemoteAccessStatus["settings"], string?]) =>
    update(...args),
  createRemotePairing: () => createPairing(),
  revokeRemoteSession: (id: string) => revokeSession(id),
  revokeAllRemoteSessions: () => revokeAll(),
}))
vi.mock("@/lib/notify", () => ({ toast: { success: vi.fn(), error: vi.fn() } }))

import { RemoteAccessSettingsSection } from "./remote-access-settings"

describe("RemoteAccessSettingsSection", () => {
  beforeEach(() => {
    currentStatus = baseStatus
    update.mockClear()
    createPairing.mockClear()
    revokeSession.mockClear()
    revokeAll.mockClear()
  })

  it("shows remote access as off until a password is set", async () => {
    currentStatus = { ...baseStatus, hasPassword: false, listening: [] }
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <RemoteAccessSettingsSection />
      </NextIntlClientProvider>
    )
    const toggle = await screen.findByRole("switch", {
      name: en.SystemSettings.remote.enabled,
    })
    expect(toggle.getAttribute("aria-checked")).toBe("false")
    expect(toggle.hasAttribute("disabled")).toBe(true)
  })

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
      { ...baseStatus.settings, addresses: ["100.64.0.8", "100.0.0.1"] },
      undefined
    )
    expect(await screen.findByText("https://100.0.0.1:7421/")).toBeDefined()
  })

  it("lists the certificate's host names instead of bare addresses", async () => {
    update.mockResolvedValueOnce({
      ...baseStatus,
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
      { ...baseStatus.settings, keyPath: "/certs/new.key" },
      undefined
    )
    expect(await screen.findAllByText("https://box.ts.net:7421/")).toHaveLength(
      1
    )
  })

  it("supports pure HTTP mode without certificate, generates pairing QR, and revokes sessions", async () => {
    currentStatus = {
      ...baseStatus,
      settings: {
        enabled: true,
        addresses: ["100.64.0.8"],
        certPath: "",
        keyPath: "",
      },
      tlsEnabled: false,
    }
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <RemoteAccessSettingsSection />
      </NextIntlClientProvider>
    )
    expect(await screen.findByText("http://100.64.0.8:7421/")).toBeDefined()

    // 生成一次性配对链接并渲染本地 SVG 二维码
    await userEvent.click(screen.getByRole("button", { name: "Generate link" }))
    expect(createPairing).toHaveBeenCalledTimes(1)
    expect(
      await screen.findByText(
        "http://100.64.0.8:7421/__berth/pair?token=test-token-123"
      )
    ).toBeDefined()
    expect(screen.getByRole("img", { name: "Pairing QR code" })).toBeDefined()

    // 踢出指定设备会话
    expect(screen.getByText("iPhone · Safari")).toBeDefined()
    await userEvent.click(screen.getByRole("button", { name: "Revoke" }))
    expect(revokeSession).toHaveBeenCalledWith("sess-1")
  })
})
