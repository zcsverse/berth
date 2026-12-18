import { describe, expect, it } from "vitest"
import type { FileWorkspaceTab } from "@/lib/files/file-workspace-tab"
import {
  hasFileReaderMetaChanged,
  hasSplitRelevantFileStateChanged,
  type FileReaderMetaSnapshot,
} from "./workspace-runtime-host"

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
