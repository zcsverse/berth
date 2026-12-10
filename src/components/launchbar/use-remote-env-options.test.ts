import { describe, expect, it, vi } from "vitest"
import {
  buildRemoteEnvOptions,
  decodeRemoteEnvValue,
  encodeRemoteEnvValue,
  projectBasename,
} from "@/components/launchbar/use-remote-env-options"
import type { Device, NodeOverview } from "@/lib/devices"
import { routeArgs } from "@/lib/transport/device"

const transportCall = vi.hoisted(() => vi.fn())

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({
    call: (...args: unknown[]) => transportCall(...args),
  }),
}))

import { createTerminalSession } from "@/lib/api"

describe("remoteEnv option helpers", () => {
  it("encodes and decodes remoteEnv target values cleanly", () => {
    const encoded = encodeRemoteEnvValue({
      deviceId: 5,
      remoteCwd: "C:\\work\\berth",
    })
    expect(decodeRemoteEnvValue(encoded)).toEqual({
      deviceId: 5,
      remoteCwd: "C:\\work\\berth",
    })
    expect(decodeRemoteEnvValue("")).toBeNull()
    expect(decodeRemoteEnvValue("not-json")).toBeNull()
  })

  it("extracts project basenames for POSIX and Windows paths", () => {
    expect(projectBasename("/srv/projects/berth/")).toBe("berth")
    expect(projectBasename("C:\\Users\\dev\\repo\\")).toBe("repo")
  })

  it("builds deduplicated options only for node-enabled devices", () => {
    const devices: Device[] = [
      {
        id: 1,
        name: "ssh-only",
        target: "ssh-only",
        localDir: "/tmp/ssh-only",
        node: null,
        shown: ["/srv/ignored"],
      },
      {
        id: 2,
        name: "node-a",
        target: "node-a",
        localDir: "/tmp/node-a",
        node: { berth: "/usr/bin/berth", status: { state: "online" } },
        shown: ["/srv/app", "/srv/extra"],
      },
    ]
    const overviews = new Map<number, NodeOverview | null>([
      [
        2,
        {
          host: "node-a",
          os: "linux",
          projects: [
            {
              id: 1,
              name: "My App",
              path: "/srv/app",
              git_branch: null,
              parent_id: null,
              is_open: true,
              opened_at: "2026-01-01T00:00:00Z",
              sort_order: 0,
            },
          ],
        },
      ],
    ])

    const options = buildRemoteEnvOptions(devices, overviews)
    expect(options).toEqual([
      {
        value: encodeRemoteEnvValue({ deviceId: 2, remoteCwd: "/srv/app" }),
        label: "node-a · My App",
      },
      {
        value: encodeRemoteEnvValue({ deviceId: 2, remoteCwd: "/srv/extra" }),
        label: "node-a · extra",
      },
    ])
  })
})

describe("createTerminalSession remoteEnv transport passthrough", () => {
  it("forwards remoteEnv on terminal_create and keeps request routed to local host", async () => {
    transportCall.mockResolvedValueOnce({ terminalId: "term-1" })

    await createTerminalSession({
      cwd: "/local/project",
      folderId: 7,
      agentId: "claude",
      remoteEnv: { deviceId: 3, remoteCwd: "/srv/app" },
      rows: 24,
      cols: 80,
    })

    expect(transportCall).toHaveBeenCalledTimes(1)
    const [command, payload] = transportCall.mock.calls[0] as [
      string,
      Record<string, unknown>,
    ]
    expect(command).toBe("terminal_create")
    expect(payload.remoteEnv).toEqual({
      deviceId: 3,
      remoteCwd: "/srv/app",
    })
    // 本机启动带 remoteEnv 的 Agent 必须发往本机宿主，不被 device 路由拦截。
    expect(routeArgs(payload)).toBeNull()
  })
})
