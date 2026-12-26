import { useAgentProfilesStore } from "@/hooks/use-agent-profiles"
import { describe, expect, it } from "vitest"
import type { AgentPaneRow } from "@/lib/terminal/agent-panes"
import { deviceFolderId, deviceTerminalId } from "@/lib/transport/device"
import type { TerminalDescriptor } from "@/lib/types"
import {
  buildSidebarSessions,
  sessionTitle,
  switcherOrder,
} from "./sidebar-sessions"

function d(
  id: string,
  folderId: number | null,
  extra: Partial<TerminalDescriptor> = {}
): TerminalDescriptor {
  return {
    terminalId: id,
    backendInstanceId: "b",
    folderId,
    title: "",
    initialCwd: folderId == null ? "/tmp/x" : `/p/${folderId}`,
    shell: "/bin/bash",
    status: "running",
    processId: 1,
    createdAt: "",
    exitedAt: null,
    ...extra,
  }
}

function pane(
  descriptor: TerminalDescriptor,
  state: AgentPaneRow["state"]
): AgentPaneRow {
  return { descriptor, state, since: 1 }
}

describe("sessionTitle", () => {
  it("drops the spinner an agent puts before its title", () => {
    for (const title of ["✳ 修复登录", "⠂ 修复登录", "修复登录"])
      expect(sessionTitle(null, d("a", 1, { title }))).toBe("修复登录")
    expect(sessionTitle(null, d("a", 1, { title: "~/repo" }))).toBe("~/repo")
  })

  it("drops the directory from generated titles inside a project", () => {
    const title = "bash · repo"
    const at = { title, initialCwd: "/p/repo" }
    expect(sessionTitle(null, d("a", 1, at))).toBe("bash")
    expect(
      sessionTitle(null, d("a", 1, { ...at, foregroundCommand: "pnpm" }))
    ).toBe("pnpm")
    // 不在项目里的没有目录可看，保留全名
    expect(sessionTitle(null, d("a", null, at))).toBe(title)
    expect(sessionTitle(null, d("a", 1, { ...at, title: "修复 · 登录" }))).toBe(
      "修复 · 登录"
    )
  })

  it("tells apart terminals of the same agent", () => {
    const ref = (id: number) => `v1.${btoa(JSON.stringify({ pane_id: id }))}`
    const at = {
      title: "Some Agent · repo",
      initialCwd: "/p/repo",
      agentId: "some",
    }
    expect(
      [7, 8].map((id) =>
        sessionTitle(null, d("a", 1, { ...at, targetRef: ref(id) }))
      )
    ).toEqual(["Some Agent 7", "Some Agent 8"])
    // 前台就是 shell 本身也不丢编号
    const shell = { title: "bash · repo", initialCwd: "/p/repo" }
    expect(
      sessionTitle(
        null,
        d("a", 1, { ...shell, foregroundCommand: "bash", targetRef: ref(9) })
      )
    ).toBe("bash 9")

    useAgentProfilesStore.setState({
      byDevice: {
        0: {
          agents: [{ id: "some", name: "Some Agent" }],
        } as never,
      },
    })
    const topic = { ...at, title: "Some Agent · 修复登录" }
    expect(sessionTitle(null, d("a", 1, topic))).toBe("修复登录")
    // 新会话：Agent 只写了自己的名字
    const fresh = { ...at, title: "✳ Some Agent", targetRef: ref(7) }
    expect(sessionTitle(null, d("a", 1, fresh))).toBe("Some Agent 7")
    useAgentProfilesStore.setState({ byDevice: {} })
  })

  it("prefers the terminal title, then tab title, command, directory", () => {
    const desc = d("t", 1, { cwd: "/p/1/src", foregroundCommand: "bash" })
    expect(
      sessionTitle("Pi · barrier", { ...desc, title: "重构 transport" })
    ).toBe("重构 transport")
    expect(sessionTitle(" Pi · barrier ", desc)).toBe("Pi · barrier")
    // 前台就是 shell 本身时不算命令
    expect(sessionTitle(null, desc)).toBe("src")
    expect(sessionTitle(null, { ...desc, foregroundCommand: "pnpm" })).toBe(
      "pnpm"
    )
    expect(sessionTitle(null, null)).toBe("Terminal")
  })
})

describe("buildSidebarSessions", () => {
  const folders = [
    { id: 1, path: "/p/1" },
    { id: 2, path: "/p/1/wt" },
    { id: deviceFolderId(3, 7), path: "/remote" },
  ]

  it("one row per session, placed in the deepest project, with status", () => {
    const agent = d("a", 1, { agentId: "claude", cwd: "/p/1/wt/src" })
    const remote = d("r", deviceFolderId(3, 7), { agentId: "x" })
    const sessions = buildSidebarSessions({
      tabs: [
        { id: "tab-a", kind: "terminal", folderId: 1, terminalId: "a" },
        { id: "conv", kind: "conversation", folderId: 1, title: "对话" },
      ],
      panes: [pane(agent, "attention"), pane(remote, "working")],
      inventory: [d("gone", 1, { status: "exited" })],
      folders,
      seen: {},
      detachedDevice: () => 0,
    })
    expect(
      sessions.map((s) => [s.id, s.device, s.folderId, s.dot, s.tabId])
    ).toEqual([
      ["tab-a", 0, 2, "attention", "tab-a"],
      ["terminal:r", 3, deviceFolderId(3, 7), "working", null],
      ["conv", 0, 1, null, "conv"],
    ])
  })

  it("seen attention and plain shells show no dot", () => {
    const [agent, shell] = buildSidebarSessions({
      tabs: [],
      panes: [
        pane(d("a", 1, { agentId: "x" }), "attention"),
        pane(d("s", 1), "working"),
      ],
      inventory: [],
      folders,
      seen: { a: 1 },
      detachedDevice: () => 0,
    })
    expect([agent.dot, shell.dot]).toEqual([null, null])
  })

  it("terminals of removed projects are unassigned, not guessed by cwd; hidden ones are dropped", () => {
    const sessions = buildSidebarSessions({
      tabs: [],
      panes: [],
      inventory: [
        d("stale", 99, { initialCwd: "/p/1/sub" }),
        d("ssh", null, { initialCwd: "/data/remote/4" }),
        d("hidden", null, { initialCwd: "/remote/unshown" }),
      ],
      folders,
      seen: {},
      detachedDevice: (desc) =>
        desc.terminalId === "hidden"
          ? null
          : desc.initialCwd === "/data/remote/4"
            ? 4
            : 0,
    })
    expect(sessions).toHaveLength(2)
    const [stale, home] = sessions
    expect([stale.folderId, stale.device]).toEqual([null, 0])
    expect([home.folderId, home.device]).toEqual([null, 4])
    expect(home.descriptor?.terminalId).toBe("ssh")
  })

  it("a kept device terminal tab missing from the inventory is listed under its device", () => {
    const [kept] = buildSidebarSessions({
      tabs: [
        {
          id: "tab-off",
          kind: "terminal",
          folderId: null,
          terminalId: deviceTerminalId(3, "t-off"),
        },
      ],
      panes: [],
      inventory: [],
      folders,
      seen: {},
      detachedDevice: () => 0,
    })
    expect([kept.device, kept.folderId]).toEqual([3, null])
  })
})

describe("switcherOrder", () => {
  it("puts the previously used session first, then running ones, current last", () => {
    const s = (
      tabId: string | null,
      dot: "attention" | "working" | null = null
    ) => ({
      tabId,
      dot,
    })
    const order = switcherOrder(
      [s("idle"), s("cur"), s(null, "working"), s("prev"), s("older")],
      ["cur", "prev", "older"],
      "cur"
    )
    expect(order.map((x) => x.tabId)).toEqual([
      "prev",
      "older",
      null,
      "idle",
      "cur",
    ])
  })
})
