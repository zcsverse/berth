import { describe, expect, it, vi } from "vitest"
import type { FileWorkspaceTab } from "@/lib/files/file-workspace-tab"
import {
  goneTabIds,
  hasFileReaderMetaChanged,
  hasSplitRelevantFileStateChanged,
  restoreTab,
  type FileReaderMetaSnapshot,
} from "./workspace-runtime-host"
import {
  parseFileReaderState,
  serializeFileReaderState,
} from "@/lib/files/file-tab-persistence"
import * as devices from "@/lib/devices"
import * as bridge from "@/lib/runtime-bridge"
import { usePluginViewsStore } from "@/lib/plugins/plugin-views"

function makeTextTab(
  overrides: Partial<
    Extract<FileWorkspaceTab, { kind: "file"; dataMode: "text" }>
  > = {}
): FileWorkspaceTab {
  return {
    id: "file:/repo/a.ts",
    kind: "file",
    dataMode: "text",
    previewKind: "text",
    folderId: 1,
    title: "a.ts",
    description: "/repo/a.ts",
    path: "/repo/a.ts",
    language: "typescript",
    content: "hello",
    savedContent: "hello",
    isDirty: false,
    etag: "e1",
    mtimeMs: 100,
    readonly: false,
    lineEnding: "lf",
    loading: false,
    saveState: "idle",
    saveError: null,
    ...overrides,
  }
}

describe("WorkspaceRuntimeHost 编辑器热路径短路判定", () => {
  it("仅修改文本 content / isDirty / saveState 时不触发文件阅读区元数据持久化", () => {
    const tab1 = makeTextTab()
    const prev: FileReaderMetaSnapshot = {
      fileTabs: [tab1],
      activeFileTabId: tab1.id,
      activeTabIdByScope: { "1": tab1.id },
    }
    const edited = makeTextTab({
      content: "hello world!",
      isDirty: true,
      saveState: "saving",
      mtimeMs: 200,
    })
    const next: FileReaderMetaSnapshot = {
      fileTabs: [edited],
      activeFileTabId: tab1.id,
      activeTabIdByScope: { "1": tab1.id, none: "ignored" },
    }
    expect(hasFileReaderMetaChanged(prev, next)).toBe(false)
    expect(hasSplitRelevantFileStateChanged(prev, next)).toBe(false)
  })

  it("新增/关闭/重排 tab 或切换激活态时触发持久化与分栏折叠检查", () => {
    const tabA = makeTextTab({ id: "file:/repo/a.ts", path: "/repo/a.ts" })
    const tabB = makeTextTab({ id: "file:/repo/b.ts", path: "/repo/b.ts" })
    const base: FileReaderMetaSnapshot = {
      fileTabs: [tabA, tabB],
      activeFileTabId: tabA.id,
      activeTabIdByScope: { "1": tabA.id },
    }

    // 切换激活 tab
    expect(
      hasFileReaderMetaChanged(base, { ...base, activeFileTabId: tabB.id })
    ).toBe(true)
    expect(
      hasSplitRelevantFileStateChanged(base, {
        ...base,
        activeFileTabId: tabB.id,
      })
    ).toBe(true)

    // 重排顺序
    expect(
      hasFileReaderMetaChanged(base, { ...base, fileTabs: [tabB, tabA] })
    ).toBe(true)
    expect(
      hasSplitRelevantFileStateChanged(base, {
        ...base,
        fileTabs: [tabB, tabA],
      })
    ).toBe(true)

    // 修改 readonly（仅影响持久化，不影响分栏）
    const readonlyA = makeTextTab({
      id: "file:/repo/a.ts",
      path: "/repo/a.ts",
      readonly: true,
    })
    expect(
      hasFileReaderMetaChanged(base, { ...base, fileTabs: [readonlyA, tabB] })
    ).toBe(true)
    expect(
      hasSplitRelevantFileStateChanged(base, {
        ...base,
        fileTabs: [readonlyA, tabB],
      })
    ).toBe(false)
  })
})

describe("重启后恢复全局标签", () => {
  const page = (id: string, kind: string, extra: object) =>
    ({
      id,
      kind,
      folderId: null,
      lifetime: "global",
      title: `标题 ${id}`,
      description: `标题 ${id}`,
      path: null,
      readonly: true,
      loading: false,
      saveState: "idle",
      saveError: null,
      ...extra,
    }) as FileWorkspaceTab
  const pages = [
    page("devices:overview", "devices", { deviceId: 3 }),
    page("todo:t1", "todo", { todoId: "t1" }),
    page("todo-calendar", "todo-calendar", {}),
    page("thread:x", "thread", { threadName: "x" }),
    page("expert-chat", "expert-chat", { threadName: "y", expertId: "e1" }),
    page("expert:e1", "expert", { expertId: "e1" }),
    page("plugin-page:p/v?a=1", "plugin-page", {
      plugin: "p",
      viewId: "v",
      page: "index.html",
      params: { a: "1" },
      icon: null,
      permissions: [],
    }),
  ]
  const restart = (tabs: FileWorkspaceTab[]) =>
    parseFileReaderState(
      JSON.stringify(serializeFileReaderState(tabs, null))
    ).tabs.map(restoreTab)

  it("原样恢复；仅本项目显示的仍归原项目，插件权限不存", () => {
    expect(restart(pages)).toEqual(pages)
    const local = page("browser:1", "browser", {
      url: "https://a.b",
      lifetime: "project",
      openedInFolderId: 7,
    })
    expect(restart([local])[0]).toMatchObject({
      lifetime: "project",
      openedInFolderId: 7,
    })
    const plugin = { ...pages[6], permissions: ["run"] } as FileWorkspaceTab
    expect(restart([plugin])[0]).toMatchObject({ permissions: [] })
    // 旧版存下的知识库标签不再恢复
    const old =
      '{"version":2,"tabs":[{"kind":"hub-note","noteId":"n1","title":"旧"}]}'
    expect(parseFileReaderState(old).tabs).toEqual([])
  })

  it("标题或所看设备变了会重新保存", () => {
    const snapshot = (tab: FileWorkspaceTab): FileReaderMetaSnapshot => ({
      fileTabs: [tab],
      activeFileTabId: null,
      activeTabIdByScope: {},
    })
    const changed = (patch: object) =>
      hasFileReaderMetaChanged(
        snapshot(pages[0]),
        snapshot({ ...pages[0], ...patch } as FileWorkspaceTab)
      )
    expect(changed({ title: "新" })).toBe(true)
    expect(changed({ deviceId: 4 })).toBe(true)
    expect(changed({})).toBe(false)
  })

  it("只关掉确认已不在的，没问到的留着", async () => {
    const catalog = vi.spyOn(bridge, "runtimeBridgeOperation")
    const list = vi.spyOn(devices, "listDevices")
    const plugins = (loaded: object[]) =>
      usePluginViewsStore.setState({
        plugins: loaded as never,
        views: [],
        load: async () => {},
      })
    catalog.mockResolvedValue({ ok: true, result: { experts: [] } } as never)
    list.mockResolvedValue([])
    plugins([{ id: "other" }])
    expect(await goneTabIds(pages)).toEqual([
      "expert:e1",
      "devices:overview",
      "plugin-page:p/v?a=1",
    ])
    expect(catalog).toHaveBeenCalledWith({ method: "expert.catalog" })
    catalog.mockRejectedValue(new Error("offline"))
    list.mockRejectedValue(new Error("offline"))
    plugins([])
    expect(await goneTabIds(pages)).toEqual([])
  })
})
