import { describe, expect, it } from "vitest"
import { nextWarmTerminalIds } from "./warm-terminals"

const live = new Set(["t1", "t2", "t3", "t4", "t5", "t6"])
const none = new Set<string>()

describe("nextWarmTerminalIds", () => {
  it("keeps the 4 most recently shown terminals", () => {
    let warm: readonly string[] = []
    for (const id of ["t1", "t2", "t3", "t4", "t5"])
      warm = nextWarmTerminalIds(warm, live, [id], none)
    expect(warm).toEqual(["t2", "t3", "t4", "t5"])
    // 再显示 t2：移到最新，挤掉最旧的 t3
    warm = nextWarmTerminalIds(warm, live, ["t6", "t2"], none)
    expect(warm).toEqual(["t4", "t5", "t6", "t2"])
  })

  it("never drops visible terminals, even past the cap", () => {
    const shown = ["t1", "t2", "t3", "t4", "t5"]
    expect(nextWarmTerminalIds(["t6"], live, shown, none)).toEqual(shown)
  })

  it("drops closed and hidden exited terminals but keeps a visible exited one", () => {
    const warm = nextWarmTerminalIds(
      ["t1", "t2", "gone"],
      live,
      ["t3"],
      new Set(["t1", "t3"])
    )
    expect(warm).toEqual(["t2", "t3"])
  })

  it("returns the same array when nothing changes", () => {
    const warm = ["t1", "t2"]
    expect(nextWarmTerminalIds(warm, live, ["t2"], none)).toBe(warm)
  })

  it("AC-011: 满 4 个（1 远程 + 3 本机）再开本机终端时优先淘汰最旧本机、保留远程终端", () => {
    const remote = "berth-device://1/t1"
    const allLive = new Set([remote, "l1", "l2", "l3", "l4"])
    const prev = [remote, "l1", "l2", "l3"]
    const next = nextWarmTerminalIds(prev, allLive, ["l4"], none)
    expect(next).toEqual([remote, "l2", "l3", "l4"])
  })

  it("AC-012: 纯远程场景下严格按原 LRU 顺序淘汰且总上限不变", () => {
    const r = [
      "berth-device://1/t1",
      "berth-device://1/t2",
      "berth-device://1/t3",
      "berth-device://1/t4",
      "berth-device://1/t5",
    ]
    const allLive = new Set(r)
    let warm: readonly string[] = []
    for (const id of r) {
      warm = nextWarmTerminalIds(warm, allLive, [id], none)
    }
    expect(warm).toEqual([r[1], r[2], r[3], r[4]])
  })
})
