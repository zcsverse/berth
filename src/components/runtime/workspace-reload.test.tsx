import { act, cleanup, render } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { PersistedFileReaderTab } from "@/lib/files/file-tab-persistence"
import { projectWorkspaceLayout } from "@/lib/workspace/workspace-layout-projection"
import {
  resetAppWorkspaceStore,
  useAppWorkspaceStore,
} from "@/stores/app-workspace-store"
import {
  resetTabStore,
  runRecoveryOnce,
  useTabStore,
  type TabItemInternal,
} from "@/stores/tab-store"
import {
  resetWorkspaceFileStore,
  useWorkspaceFileStore,
} from "@/stores/workspace-file-store"
import {
  resetWorkspaceLayoutStore,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store"
import { restoreTab, WorkspaceRuntimeHost } from "./workspace-runtime-host"

vi.mock("@/hooks/workspace/use-open-file-tabs-watch", () => ({
  useOpenFileTabsWatch: () => {},
}))
vi.mock("@/hooks/workspace/use-workspace-state-store", () => ({
  useWorkspaceStateStore: () => ({}),
}))
vi.mock("next-intl", async (original) => ({
  ...(await original<typeof import("next-intl")>()),
  useTranslations: () => (key: string) => key,
}))
vi.mock("@/lib/api", async (original) => ({
  ...(await original<typeof import("@/lib/api")>()),
  findMissingFiles: async () => [],
}))
vi.mock("@/lib/todos/personal-todos", async (original) => ({
  ...(await original<typeof import("@/lib/todos/personal-todos")>()),
  subscribeTodoRunLaunched: async () => () => {},
}))

const folders = [1, 2, 3].map((id) => ({
  id,
  name: `p${id}`,
  path: `/p${id}`,
  kind: "regular",
  project: null,
})) as never

const terminal = (id: string, folderId: number | null, isPinned = false) =>
  ({
    kind: "terminal",
    id: `terminal:${id}`,
    terminalId: id,
    backendInstanceId: "b",
    folderId,
    title: id,
    isPinned,
  }) as TabItemInternal

const file = (
  path: string,
  rest: Partial<Extract<PersistedFileReaderTab, { kind: "file" }>> = {}
) => restoreTab({ kind: "file", path, folderId: 2, readonly: false, ...rest })

/** 打开 Berth（重置内存、挂上运行时、数据到齐后恢复） */
async function launch(terminals: TabItemInternal[]) {
  cleanup()
  resetTabStore()
  resetAppWorkspaceStore()
  resetWorkspaceFileStore()
  resetWorkspaceLayoutStore()
  render(<WorkspaceRuntimeHost />)
  await act(async () => {
    useAppWorkspaceStore.setState({
      folders,
      allFolders: folders,
      foldersHydrated: true,
    })
    useTabStore.setState({
      rawTabs: terminals,
      tabsHydrated: true,
      terminalInventoryHasSnapshot: true,
      terminalInventoryResolved: true,
    })
    runRecoveryOnce()
  })
}

/** 用户看到的：在哪个项目、焦点在哪侧、阅读区和辅助面板各是什么 */
function seen() {
  const tabs = useTabStore.getState()
  const workspace = useAppWorkspaceStore.getState()
  const layout = projectWorkspaceLayout(useWorkspaceLayoutStore.getState(), {
    primaryTabs: tabs.tabs,
    rawPrimaryTabs: tabs.rawTabs,
    fileTabs: useWorkspaceFileStore.getState().fileTabs,
    activeFolderId: workspace.activeFolderId,
    allFolders: workspace.allFolders,
  })
  return {
    project: workspace.activeFolderId,
    pane: layout.activePane,
    reading: layout.activeTabByPane.files?.id ?? null,
    terminal: tabs.activeTabId,
  }
}

async function reload(terminals: TabItemInternal[], use: () => void) {
  await launch(terminals)
  await act(async () => {
    useWorkspaceFileStore.setState({
      fileTabs: [
        restoreTab({ kind: "todo", todoId: "T", title: "T" }),
        file("/p2/a.ts"),
        file("/p2/b.ts"),
        file("/p3/guest.ts", { folderId: 3, shownInFolderIds: [2] }),
      ],
    })
  })
  await act(async () => use())
  // 应用里由 TabRuntimeEffects 在终端 / 项目变化时存
  await act(async () => useTabStore.getState().persistLastActiveContext())
  window.dispatchEvent(new Event("beforeunload"))
  const before = seen()
  await launch(terminals)
  return { before, after: seen() }
}

const openFile = (path: string) => {
  useTabStore.getState().activateFolderWorkspace(2)
  const tab = useWorkspaceFileStore
    .getState()
    .fileTabs.find((item) => item.path === path)!
  useWorkspaceLayoutStore.getState().activateFileTab(tab.id)
}

describe("刷新后与离开时一致", () => {
  beforeEach(() => localStorage.clear())

  it.each<[string, TabItemInternal[], () => void, object]>([
    [
      "正在看项目里的文件",
      [terminal("t2", 2)],
      () => openFile("/p2/b.ts"),
      { project: 2, pane: "files", reading: "file:%2Fp2%2Fb.ts" },
    ],
    [
      "项目没有终端",
      [],
      () => openFile("/p2/b.ts"),
      { project: 2, pane: "files", reading: "file:%2Fp2%2Fb.ts" },
    ],
    [
      "看的是在这里点开的别的项目的文件",
      [terminal("t2", 2)],
      () => openFile("/p3/guest.ts"),
      { project: 2, pane: "files", reading: "file:%2Fp3%2Fguest.ts" },
    ],
    [
      "焦点在辅助面板",
      [terminal("t2", 2), terminal("t2b", 2)],
      () => {
        openFile("/p2/b.ts")
        useTabStore.setState({ activeTabId: "terminal:t2b" })
        useWorkspaceLayoutStore.getState().activateConversationPane()
      },
      {
        project: 2,
        pane: "conversation",
        reading: "file:%2Fp2%2Fb.ts",
        terminal: "terminal:t2b",
      },
    ],
    [
      "当前终端是别的项目钉住的",
      [terminal("t2", 2), terminal("pin3", 3, true)],
      () => {
        openFile("/p2/b.ts")
        useTabStore.setState({ activeTabId: "terminal:pin3" })
      },
      { project: 2, terminal: "terminal:pin3" },
    ],
    [
      "当前终端钉住了、不属于任何项目",
      [terminal("t2", 2), terminal("loose", null, true)],
      () => {
        openFile("/p2/b.ts")
        useTabStore.setState({ activeTabId: "terminal:loose" })
      },
      { project: 2, terminal: "terminal:loose" },
    ],
    [
      "不在任何项目里",
      [terminal("t2", 2)],
      () => {
        useTabStore.getState().leaveFolderWorkspace()
        const [todo] = useWorkspaceFileStore.getState().fileTabs
        useWorkspaceLayoutStore.getState().activateFileTab(todo.id)
      },
      { project: null, reading: "todo:T", terminal: null },
    ],
  ])("%s", async (_name, terminals, use, expected) => {
    const { before, after } = await reload(terminals, use)
    expect(before).toMatchObject(expected)
    expect(after).toEqual(before)
  })
})
