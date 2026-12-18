import { renderHook } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import {
  buildAgentPaneRows,
  countAttention,
  interruptKeyFor,
  paneAgentState,
  paneFolderId,
  sameTerminalDescriptor,
} from "@/lib/terminal/agent-panes"
import type { AgentProfileSummary } from "@/lib/transport/launchbar"
import type { TerminalAgentSignal, TerminalDescriptor } from "@/lib/types"

function pane(
  terminalId: string,
  state: TerminalAgentSignal["state"] | null,
  extra: Partial<TerminalDescriptor> = {}
): TerminalDescriptor {
  return {
    terminalId,
    backendInstanceId: "b",
    folderId: 1,
    title: terminalId,
    initialCwd: "/p",
    shell: "/bin/sh",
    status: "running",
    processId: 1,
    createdAt: "2026-10-01T00:00:00Z",
    exitedAt: null,
    agentId: "pi",
    agentSignal: state
      ? {
          state,
          notification: null,
          stateChangedAt: 100,
          progressState: "hidden",
          progress: 0,
        }
      : null,
    ...extra,
  }
}

describe("agent panes", () => {
  it("maps pane state, exit wins and missing signal is idle", () => {
    expect(paneAgentState(pane("a", "attention"))).toBe("attention")
    expect(paneAgentState(pane("a", "working"))).toBe("working")
    expect(paneAgentState(pane("a", null))).toBe("idle")
    expect(paneAgentState(pane("a", "attention", { status: "exited" }))).toBe(
      "exited"
    )
  })

  it("counts only attention panes", () => {
    const rows = buildAgentPaneRows(
      [
        pane("a", "attention"),
        pane("b", "working"),
        pane("c", "attention"),
        pane("d", "attention", { status: "exited" }),
      ],
      [],
      0
    )
    expect(countAttention(rows)).toBe(2)
    expect(countAttention([])).toBe(0)
  })

  it("reuses rows and the array when a poll returns the same panes", () => {
    const first = buildAgentPaneRows(
      [pane("a", "working"), pane("b", null)],
      [],
      0
    )
    const same = buildAgentPaneRows(
      [pane("a", "working"), pane("b", null)],
      first,
      2000
    )
    expect(same).toBe(first)

    const next = buildAgentPaneRows(
      [pane("a", "working"), pane("b", null, { title: "renamed" })],
      first,
      4000
    )
    expect(next).not.toBe(first)
    expect(next[0]).toBe(first[0])
    expect(next[1]?.descriptor.title).toBe("renamed")
  })

  it("does not count a plain shell ringing the bell", () => {
    const rows = buildAgentPaneRows(
      [pane("a", "attention", { agentId: null })],
      [],
      0
    )
    expect(countAttention(rows)).toBe(0)
  })

  it("puts a pane under the deepest registered folder containing its cwd", () => {
    const folders = [
      { id: 1, path: "/repo" },
      { id: 2, path: "/repo/" + "wt" },
      { id: 3, path: "/repo-feat" },
    ]
    const at = (cwd: string | null, extra: Partial<TerminalDescriptor> = {}) =>
      paneFolderId(
        pane("a", null, { cwd, initialCwd: "/repo", ...extra }),
        folders
      )
    expect(at("/repo/wt/src")).toBe(2)
    expect(at("/repo/src")).toBe(1)
    // 前缀相同但不是子目录。
    expect(at("/repo-feat")).toBe(3)
    expect(at(null)).toBe(1)
    // 不在任何已注册目录里：仍归会话所属项目。
    expect(at("/tmp")).toBe(1)
    // 独立终端不按 cwd 补项目。
    expect(at("/repo/wt", { folderId: null })).toBeNull()
  })

  it("skips attention the user has seen until the next round", () => {
    const rows = buildAgentPaneRows([pane("a", "attention")], [], 0)
    expect(countAttention(rows, { a: 100_000 })).toBe(0)
    const next = buildAgentPaneRows(
      [
        pane("a", "attention", {
          agentSignal: {
            ...rows[0].descriptor.agentSignal!,
            stateChangedAt: 200,
          },
        }),
      ],
      rows,
      0
    )
    expect(countAttention(next, { a: 100_000 })).toBe(1)
  })

  it("keeps since while state holds and uses termd time for attention", () => {
    const first = buildAgentPaneRows([pane("a", "working")], [], 1_000)
    const same = buildAgentPaneRows([pane("a", "working")], first, 5_000)
    expect(same[0].since).toBe(1_000)
    const idle = buildAgentPaneRows([pane("a", "idle")], same, 9_000)
    expect(idle[0].since).toBe(9_000)
    const attention = buildAgentPaneRows([pane("a", "attention")], idle, 9_500)
    expect(attention[0].since).toBe(100_000)
  })

  it("falls back to Escape when interruptKey is not declared", () => {
    const agents = [
      { id: "demo", name: "Demo", interruptKey: "C-c" },
      { id: "plain", name: "Plain", interruptKey: null },
    ] as AgentProfileSummary[]
    expect(interruptKeyFor("demo", agents)).toBe("C-c")
    expect(interruptKeyFor("plain", agents)).toBe("Escape")
    expect(interruptKeyFor("missing", agents)).toBe("Escape")
    expect(interruptKeyFor(null, agents)).toBe("Escape")
  })

  it("compares descriptors shallowly without replacing descriptor reference when unchanged", () => {
    const a = pane("a", "working", {
      launchInputs: { expert: "dev", model: "claude" },
    })
    const same = pane("a", "working", {
      launchInputs: { expert: "dev", model: "claude" },
    })
    const diffSignal = pane("a", "working", {
      agentSignal: {
        ...a.agentSignal!,
        notification: "need input",
      },
    })
    const diffInputs = pane("a", "working", {
      launchInputs: { expert: "dev", model: "gpt" },
    })

    expect(sameTerminalDescriptor(a, same)).toBe(true)
    expect(sameTerminalDescriptor(a, diffSignal)).toBe(false)
    expect(sameTerminalDescriptor(a, diffInputs)).toBe(false)

    const first = buildAgentPaneRows([a], [], 1_000)
    const second = buildAgentPaneRows([same], first, 2_000)
    expect(second).toBe(first)
    expect(second[0].descriptor).toBe(a)

    const third = buildAgentPaneRows([diffInputs], first, 3_000)
    expect(third).not.toBe(first)
    expect(third[0].descriptor).toBe(diffInputs)
  })
})

describe("seen attention", () => {
  it("survives a reload", async () => {
    const first = await import("@/lib/terminal/agent-panes")
    first.useAgentPaneStore.setState({ seen: { t1: 6_000 } })
    vi.resetModules()
    const reloaded = await import("@/lib/terminal/agent-panes")
    expect(reloaded.useAgentPaneStore.getState().seen).toEqual({ t1: 6_000 })
  })
})

describe("agent panes polling", () => {
  it("0 终端时暂停 10s 轮询，事件唤醒且有运行态终端后恢复轮询并在后台跳过", async () => {
    vi.useFakeTimers()
    vi.resetModules()

    const handlers = new Map<string, Set<() => void>>()
    const deviceLineWatchers = new Set<() => void>()
    const fetchTerminalInventory = vi.fn<() => Promise<TerminalDescriptor[]>>()
    fetchTerminalInventory.mockResolvedValue([])

    vi.doMock("@/lib/terminal/terminal-inventory-query", () => ({
      fetchTerminalInventory,
    }))
    vi.doMock("@/lib/platform", () => ({
      subscribe: vi.fn(async (event: string, handler: () => void) => {
        let set = handlers.get(event)
        if (!set) {
          set = new Set()
          handlers.set(event, set)
        }
        set.add(handler)
        return () => set?.delete(handler)
      }),
    }))
    vi.doMock("@/lib/transport/device", () => ({
      subscribeDevices: vi.fn(() => () => {}),
      watchDeviceLines: vi.fn((watcher: () => void) => {
        deviceLineWatchers.add(watcher)
        return () => deviceLineWatchers.delete(watcher)
      }),
    }))

    const originalHidden = Object.getOwnPropertyDescriptor(document, "hidden")
    const originalVisibility = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState"
    )
    const setHidden = (hidden: boolean) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      })
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => (hidden ? "hidden" : "visible"),
      })
      document.dispatchEvent(new Event("visibilitychange"))
    }

    try {
      const mod = await import("@/lib/terminal/agent-panes")
      const { unmount } = renderHook(() => mod.useAttentionCount())

      // 首次挂载拉取一次，返回 0 终端
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(1)

      // 0 终端且上次拉取成功：推进 30s 不应触发周期轮询
      await vi.advanceTimersByTimeAsync(30_000)
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(1)

      // 设备上线事件唤醒拉取，仍为 0 终端，继续保持暂停
      for (const watcher of deviceLineWatchers) watcher()
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(2)

      // terminal://inventory-changed 唤醒并返回运行态终端：恢复 10s 兜底轮询
      fetchTerminalInventory.mockResolvedValue([pane("t1", "working")])
      for (const handler of handlers.get("terminal://inventory-changed") ??
        []) {
        handler()
      }
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(3)

      await vi.advanceTimersByTimeAsync(10_000)
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(4)

      // 页面切后台（document.hidden = true）：跳过当次轮询
      setHidden(true)
      await vi.advanceTimersByTimeAsync(20_000)
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(4)

      // 切回前台且终端归零：立刻拉取一次并重新暂停 10s 轮询
      fetchTerminalInventory.mockResolvedValue([])
      setHidden(false)
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(5)

      await vi.advanceTimersByTimeAsync(30_000)
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(5)

      unmount()
    } finally {
      if (originalHidden) {
        Object.defineProperty(document, "hidden", originalHidden)
      } else {
        delete (document as unknown as Record<string, unknown>).hidden
      }
      if (originalVisibility) {
        Object.defineProperty(document, "visibilityState", originalVisibility)
      } else {
        delete (document as unknown as Record<string, unknown>).visibilityState
      }
      vi.doUnmock("@/lib/terminal/terminal-inventory-query")
      vi.doUnmock("@/lib/platform")
      vi.doUnmock("@/lib/transport/device")
      vi.useRealTimers()
    }
  })
})
