import { renderHook } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import {
  type AgentPaneRow,
  buildAgentPaneRows,
  busyTerminalCount,
  paneAgentState,
  paneDot,
  paneFolderId,
  sameTerminalDescriptor,
  useAgentPaneStore,
  useMarkAttentionSeen,
} from "@/lib/terminal/agent-panes"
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

/** 显示蓝点的行数。 */
const countAttention = (
  rows: AgentPaneRow[],
  seen: Parameters<typeof paneDot>[1] = {}
) => rows.filter((row) => paneDot(row, seen) === "attention").length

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
    const attention = buildAgentPaneRows(
      [pane("a", "attention")],
      buildAgentPaneRows([pane("a", "idle")], [], 9_000),
      9_500
    )
    expect(attention[0].since).toBe(100_000)
  })

  it("marks a finished pane unviewed until seen, once per round of work", () => {
    const next = (
      state: "working" | "idle" | "attention",
      rows: ReturnType<typeof buildAgentPaneRows>,
      now: number
    ) => buildAgentPaneRows([pane("a", state)], rows, now)

    // 首次读到就空闲：没有「刚完成」。
    const initial = next("idle", [], 1_000)
    expect(paneDot(initial[0], {})).toBeNull()

    const working = next("working", initial, 2_000)
    expect(paneDot(working[0], {})).toBe("working")
    const done = next("idle", working, 3_000)
    expect(paneDot(done[0], {})).toBe("attention")
    expect(next("idle", done, 4_000)).toBe(done)

    // 看过即消失；停下后的久等提醒不再亮。
    const seen = { a: done[0].since }
    expect(paneDot(done[0], seen)).toBeNull()
    const nudged = next("attention", done, 5_000)
    expect(paneDot(nudged[0], seen)).toBeNull()
    expect(paneDot(next("attention", nudged, 6_000)[0], seen)).toBeNull()

    // 重新工作后停下是新的一轮。
    const again = next("idle", next("working", nudged, 7_000), 8_000)
    expect(paneDot(again[0], seen)).toBe("attention")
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
  it("marks a finished pane seen only once its terminal is visible", () => {
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(true)
    const working = buildAgentPaneRows([pane("v", "working")], [], 1_000)
    const rows = buildAgentPaneRows([pane("v", "idle")], working, 2_000)
    useAgentPaneStore.setState({ rows, seen: {} })
    const { rerender, unmount } = renderHook(
      ({ visible }) => useMarkAttentionSeen("v", visible),
      { initialProps: { visible: false } }
    )
    const dot = () => paneDot(rows[0], useAgentPaneStore.getState().seen)
    expect(dot()).toBe("attention")
    rerender({ visible: true })
    expect(dot()).toBeNull()
    unmount()
    focus.mockRestore()
  })

  it("survives a reload", async () => {
    const first = await import("@/lib/terminal/agent-panes")
    first.useAgentPaneStore.setState({ seen: { t1: 6_000 } })
    vi.resetModules()
    const reloaded = await import("@/lib/terminal/agent-panes")
    expect(reloaded.useAgentPaneStore.getState().seen).toEqual({ t1: 6_000 })
  })
})

describe("agent panes reading", () => {
  it("有终端在跑也不定时读：变化通知才读，后台不读、回到前台补读，读失败才重试", async () => {
    vi.useFakeTimers()
    vi.resetModules()

    const handlers = new Map<string, Set<() => void>>()
    const deviceLineWatchers = new Set<() => void>()
    const fetchTerminalInventory = vi.fn<() => Promise<TerminalDescriptor[]>>()
    fetchTerminalInventory.mockResolvedValue([pane("t1", "working")])
    const missed = new Set<() => void>()

    vi.doMock("@/lib/terminal/terminal-inventory-query", () => ({
      fetchTerminalInventory,
      rereadInventoryAfterChange: (read: () => void) => read(),
      onHostEventsMissed: (handler: () => void) => {
        missed.add(handler)
        return () => missed.delete(handler)
      },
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
      const { unmount } = renderHook(() => mod.useAllAgentPanes())

      const inventoryChanged = () => {
        for (const handler of handlers.get("terminal://inventory-changed") ??
          [])
          handler()
      }

      await vi.advanceTimersByTimeAsync(0)
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(1)

      // 设备上线
      for (const watcher of deviceLineWatchers) watcher()
      await vi.advanceTimersByTimeAsync(0)
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(2)

      // 读失败：隔 10 秒重试，成功后停
      fetchTerminalInventory.mockRejectedValueOnce(new Error("down"))
      inventoryChanged()
      await vi.advanceTimersByTimeAsync(10_000)
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(4)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(4)

      // 通知漏收了要补读
      for (const watcher of missed) watcher()
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(5)

      setHidden(true)
      inventoryChanged()
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(5)
      setHidden(false)
      expect(fetchTerminalInventory).toHaveBeenCalledTimes(6)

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

it("批量结束前只数还没干完的终端", () => {
  const row = (terminalId: string, state: AgentPaneRow["state"]) => ({
    descriptor: { terminalId } as TerminalDescriptor,
    state,
    since: 0,
  })
  const rows = [
    row("working", "working"),
    row("attention", "attention"),
    row("idle", "idle"),
    row("exited", "exited"),
    row("not-closing", "working"),
  ]
  expect(
    busyTerminalCount(rows, new Set(["working", "attention", "idle", "exited"]))
  ).toBe(2)
})
