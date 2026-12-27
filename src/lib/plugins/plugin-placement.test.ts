import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  line: null as { open: boolean; error: unknown } | null,
}))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: mocks.call }),
}))
vi.mock("@/lib/transport/device", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  deviceLineState: () => mocks.line,
}))

import {
  cancelPluginAction,
  findPluginProblem,
  pluginDevice,
  runPluginAction,
  usePluginViewsStore,
} from "./plugin-views"

const remoteProject = {
  id: "-3000007",
  name: "app",
  root: "berth-device://3/srv/app",
}
/** 设备 3 上装了什么。 */
let remote: { id: string; version: string }[] | null
const last = () => requests[requests.length - 1]
let requests: { request: Record<string, unknown>; device?: number }[]

beforeEach(() => {
  mocks.line = { open: true, error: null }
  remote = [{ id: "gh", version: "1.0.0" }]
  requests = []
  mocks.call.mockImplementation(
    async (
      _command: string,
      { request }: { request: Record<string, unknown> },
      options?: { device?: number }
    ) => {
      requests.push({ request, device: options?.device })
      if (request.type !== "list") return { type: "done", result: "ok" }
      return remote
        ? { type: "list", views: [], plugins: remote }
        : { type: "list", views: [{ plugin: "gh" }] }
    }
  )
  usePluginViewsStore.setState({
    plugins: [
      { id: "gh", version: "1.0.0", runsOn: "project" },
      { id: "translate", version: "1.0.0", runsOn: "current" },
    ],
  })
})

const run = (plugin: string, runId?: string) =>
  runPluginAction({
    plugin,
    script: "a.js",
    input: null,
    project: remoteProject,
    runId,
  })

describe("where a plugin runs", () => {
  it("follows the project unless the plugin belongs to the current device", async () => {
    expect(pluginDevice("gh", remoteProject.root)).toBe(3)
    expect(pluginDevice("gh", "/repo")).toBe(0)
    expect(pluginDevice("translate", remoteProject.root)).toBe(0)

    await run("translate")
    expect(requests).toHaveLength(1)
    expect(requests[0].device).toBeUndefined()
    // 参数里不能留对方身份的路径，否则又会被按路径发到那台设备。
    expect(JSON.stringify(requests[0].request)).not.toContain("berth-device")

    requests = []
    await run("gh")
    const sent = last()
    expect(sent.device).toBe(3)
    expect(sent.request.project).toEqual({
      id: "7",
      name: "app",
      root: "/srv/app",
    })
  })

  it("cancels on the device that is running it", async () => {
    let finish = () => {}
    const base = mocks.call.getMockImplementation()!
    mocks.call.mockImplementation(async (...args: unknown[]) => {
      const response = await base(...args)
      const { request } = args[1] as { request: { type: string } }
      if (request.type === "action")
        await new Promise<void>((resolve) => (finish = resolve))
      return response
    })
    const running = run("gh", "r1")
    await vi.waitFor(() => expect(last()?.request.type).toBe("action"))
    await cancelPluginAction("r1")
    expect(last()).toEqual({
      request: { type: "cancel", runId: "r1" },
      device: 3,
    })
    finish()
    await running
  })

  it("says why the device cannot run it, and recovers once it can", async () => {
    remote = []
    // 之前确认过的不再问；这里换个没确认过的设备。
    expect(await findPluginProblem("gh", 4)).toEqual({
      kind: "missing",
      device: 4,
    })
    remote = [{ id: "gh", version: "0.9.0" }]
    expect(await findPluginProblem("gh", 4)).toEqual({
      kind: "version",
      device: 4,
      here: "1.0.0",
      there: "0.9.0",
    })
    remote = [{ id: "gh", version: "1.0.0" }]
    expect(await findPluginProblem("gh", 4)).toBeNull()
    mocks.line = { open: false, error: "device.notConnected" }
    expect(await findPluginProblem("gh", 4)).toEqual({
      kind: "offline",
      device: 4,
    })
    await expect(run("gh")).rejects.toMatchObject({
      i18n_key: "problem.offline",
    })
  })

  it("accepts devices too old to report versions", async () => {
    remote = null
    expect(await findPluginProblem("gh", 5)).toBeNull()
  })
})
