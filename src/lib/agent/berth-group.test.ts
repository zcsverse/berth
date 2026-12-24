import { describe, expect, it } from "vitest"
import { mergeGroupEvents, type GroupEvent } from "./berth-group"

function event(seq: number, text: string): GroupEvent {
  return {
    schema_version: 1,
    seq,
    timestamp_ms: seq,
    kind: "message",
    text,
  }
}

describe("mergeGroupEvents", () => {
  it("merges incremental reads by sequence", () => {
    const merged = mergeGroupEvents(
      [event(1, "hello"), event(2, "old")],
      [event(2, "updated"), event(3, "next")]
    )
    expect(merged.map((item) => [item.seq, item.text])).toEqual([
      [1, "hello"],
      [2, "updated"],
      [3, "next"],
    ])
  })
})
