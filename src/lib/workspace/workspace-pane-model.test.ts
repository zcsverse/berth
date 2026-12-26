import { describe, expect, it } from "vitest"
import { reconcilePaneActiveTab } from "@/lib/workspace/workspace-pane-model"

const primary = { kind: "primary" as const, id: "terminal" }
const file = { kind: "file" as const, id: "reader" }

describe("workspace pane model", () => {
  it("keeps a pane's remembered active tab independently", () => {
    expect(reconcilePaneActiveTab(file, [primary, file])).toEqual(file)
    expect(reconcilePaneActiveTab(file, [primary])).toEqual(primary)
  })

  it("全局 tab（设置）没被点名时不补位", () => {
    const settings = { kind: "global" as const, id: "settings" }
    expect(reconcilePaneActiveTab(settings, [settings, file])).toEqual(settings)
    expect(reconcilePaneActiveTab(null, [settings, file])).toEqual(file)
    expect(reconcilePaneActiveTab(file, [settings])).toBeNull()
  })
})
