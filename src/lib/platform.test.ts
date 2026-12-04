import { afterEach, describe, expect, it } from "vitest"
import { isLocalDesktop } from "./platform"
import { generalSections } from "@/components/settings/settings-nav"

const win = window as unknown as Record<string, unknown>

describe("isLocalDesktop", () => {
  afterEach(() => {
    delete win.__TAURI_INTERNALS__
    delete win.__BERTH_REMOTE__
  })

  it("is the desktop window, not a remote browser that the shim makes look like one", () => {
    win.__TAURI_INTERNALS__ = {}
    expect(isLocalDesktop()).toBe(true)
    expect(generalSections("advanced")).toContain("backup")

    // 远程浏览器：shim 同样注入 __TAURI_INTERNALS__，系统文件框等入口要走浏览器替代或不显示
    win.__BERTH_REMOTE__ = true
    expect(isLocalDesktop()).toBe(false)
    expect(generalSections("advanced")).not.toContain("backup")
  })
})
