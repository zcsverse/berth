// @vitest-environment node
import { EventEmitter } from "node:events"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { setBrowserGuestHost } from "../../browser-guest-host"
import { handleBrowserGuestLogin } from "../../guest-lifecycle/prompts/browser-http-auth-prompt"
import { respondToBrowserPagePrompt } from "../../guest-lifecycle/prompts/browser-page-prompts"
import { installBrowserSessionPermissionHandlers } from "./browser-session-permission-handlers"
import { configureBrowserSitePermissionStore } from "./browser-site-permission-store"

vi.mock("electron", () => ({
  app: { getApplicationNameForProtocol: () => "" },
  shell: {},
  systemPreferences: {},
  BaseWindow: class {},
  WebContentsView: class {},
  BrowserWindow: class {},
  webContents: {},
  screen: {},
}))

type Request = Parameters<Electron.Session["setPermissionRequestHandler"]>[0]
type Check = Parameters<Electron.Session["setPermissionCheckHandler"]>[0]

const contents = (id: number, url = "") =>
  Object.assign(new EventEmitter(), {
    id,
    getURL: () => url,
    isDestroyed: () => false,
  }) as unknown as Electron.WebContents

const renderer = contents(1)
let directory: string
let nextGuest = 100
let guest: Electron.WebContents
let sent: { event: string; payload: Record<string, unknown> }[]
let ask: (permission: string, details?: object) => Promise<boolean>
let check: NonNullable<Check>
let mediaGuests: number[]

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "berth-site-permissions-"))
  configureBrowserSitePermissionStore(directory)
  guest = contents(nextGuest++, "https://meet.example.com/room")
  sent = []
  mediaGuests = []
  setBrowserGuestHost({
    tabIdOf: (id) => (id === guest.id ? "tab" : null),
    guestIdOf: () => guest.id,
    send: (event, payload) =>
      sent.push({ event, payload: payload as Record<string, unknown> }),
    focusRenderer: () => {},
    isInjectingInput: () => false,
    renderer: () => renderer,
    isUrlAllowed: () => true,
    onPopup: () => {},
    onMediaGranted: (wc) => mediaGuests.push(wc.id),
    locale: () => "en",
  })
  let request!: NonNullable<Request>
  installBrowserSessionPermissionHandlers(
    Object.assign(new EventEmitter(), {
      setPermissionRequestHandler: (handler: NonNullable<Request>) =>
        (request = handler),
      setPermissionCheckHandler: (handler: NonNullable<Check>) =>
        (check = handler),
    }) as unknown as Electron.Session,
    "default"
  )
  ask = (permission, details = {}) =>
    new Promise((resolve) =>
      request(guest, permission as "media", resolve, details as never)
    )
})
afterEach(() => rmSync(directory, { recursive: true, force: true }))

const answer = (value: unknown) =>
  respondToBrowserPagePrompt(renderer, {
    requestId: sent.at(-1)?.payload.requestId as string,
    answer: value,
  })

it("摄像头先问用户，允许后记住并落盘；同一网站不再问", async () => {
  const asked = ask("media", { mediaTypes: ["video", "audio"] })
  expect(sent).toMatchObject([
    {
      event: "browser://page-prompt",
      payload: {
        tabId: "tab",
        kind: "site-permission",
        details: {
          origin: "https://meet.example.com",
          permissions: ["camera", "microphone"],
        },
      },
    },
  ])
  // 别的窗口不能替用户回答
  expect(
    await respondToBrowserPagePrompt(contents(2), {
      requestId: sent[0].payload.requestId as string,
      answer: "allow",
    })
  ).toBe("rejected")
  expect(await answer("allow")).toBe("answered")
  expect(await asked).toBe(true)
  expect(mediaGuests).toEqual([guest.id])
  expect(await ask("media", { mediaTypes: ["video"] })).toBe(true)
  expect(sent).toHaveLength(1)
  expect(
    JSON.parse(
      readFileSync(join(directory, "browser-site-permissions.json"), "utf8")
    ).profiles.default
  ).toEqual({
    "https://meet.example.com": { camera: "allow", microphone: "allow" },
  })
})

it("阻止会记住；没问过的和不认识的权限都不给", async () => {
  expect(
    check(guest, "notifications", "https://meet.example.com", {} as never)
  ).toBe(false)
  const asked = ask("geolocation")
  await answer("block")
  expect(await asked).toBe(false)
  expect(await ask("geolocation")).toBe(false)
  expect(sent).toHaveLength(1)
  expect(await ask("serial")).toBe(false)
  expect(await ask("fullscreen")).toBe(true)
  expect(mediaGuests).toEqual([])
})

it("不属于任何标签的后台网页没有人可问，直接拒绝", async () => {
  const hidden = contents(nextGuest++, "https://meet.example.com/")
  guest = hidden
  setBrowserGuestHost({
    tabIdOf: () => null,
    guestIdOf: () => null,
    send: () => sent.push({ event: "", payload: {} }),
    focusRenderer: () => {},
    isInjectingInput: () => false,
    renderer: () => renderer,
    isUrlAllowed: () => true,
    onPopup: () => {},
    onMediaGranted: (wc) => mediaGuests.push(wc.id),
    locale: () => "en",
  })
  expect(await ask("geolocation")).toBe(false)
  expect(sent).toHaveLength(0)
})

it("HTTP 登录框：交回用户名密码；跨站的子资源不许弹框", async () => {
  const login = (url: string, isRequestForNavigation: boolean) => {
    const callback = vi.fn()
    const preventDefault = vi.fn()
    handleBrowserGuestLogin(
      { preventDefault },
      guest,
      {
        url,
        isRequestForNavigation,
        firstAuthAttempt: true,
      } as Electron.AuthenticationResponseDetails,
      { isProxy: false, scheme: "basic", realm: "r" } as Electron.AuthInfo,
      callback
    )
    return { callback, preventDefault }
  }
  expect(
    login("https://evil.example/pixel.png", false).preventDefault
  ).not.toBeCalled()
  expect(sent).toHaveLength(0)

  const { callback, preventDefault } = login("https://meet.example.com/", true)
  expect(preventDefault).toBeCalled()
  expect(sent[0].payload).toMatchObject({
    kind: "http-auth",
    details: { origin: "https://meet.example.com", retry: false },
  })
  await answer({ username: "alice", password: "secret" })
  expect(callback).toBeCalledWith("alice", "secret")
})
