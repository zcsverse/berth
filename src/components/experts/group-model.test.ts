import { describe, expect, it } from "vitest"
import type { GroupEvent } from "@/lib/agent/berth-group"
import { delegationProgress } from "./group-model"

function message(
  seq: number,
  author: string,
  extra: Partial<GroupEvent> = {}
): GroupEvent {
  return {
    schema_version: 1,
    seq,
    timestamp_ms: seq * 1_000,
    kind: "message",
    author,
    ...extra,
  }
}

describe("delegationProgress", () => {
  it("marks a question answered together with a later one as superseded", () => {
    const events = [
      message(1, "user", { to: "a", text: "first" }),
      message(2, "user", { to: "a", text: "second" }),
      message(3, "a", { source: "transcript", reply_to: 2 }),
      message(4, "user", { to: "a", text: "third" }),
    ]
    const progress = delegationProgress(events, {
      1: "delivered",
      2: "delivered",
      4: "delivered",
    })
    expect(progress(1)?.state).toBe("superseded")
    expect(progress(2)).toEqual({ state: "done", result: 3 })
    expect(progress(4)?.state).toBe("working")
  })
})
