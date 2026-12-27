import { cleanup, render } from "@testing-library/react"
import { afterEach, expect, it, vi } from "vitest"
import {
  FileTree,
  FileTreeFile,
  FileTreeFolder,
} from "@/components/ai-elements/file-tree"
import { useDeviceSnapshotStore, type Device } from "@/lib/devices"
import { listReadingArea } from "@/lib/files/reading-area"
import { devicePath } from "@/lib/transport/device"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"

vi.mock("@/hooks/workspace/use-workspace-layout", () => ({
  readWorkspaceLayoutProjection: () => ({
    mode: "fusion",
    activePane: "files",
    activeTabByPane: { files: { kind: "file", id: "a" } },
  }),
}))

afterEach(() => {
  cleanup()
  useWorkspaceFileStore.setState({ fileTabs: [], activeFileTabId: null })
})

/** 真实的文件树；`closed` 是侧栏收起时的样子。 */
function selectedAll(paths: string[], root = "/p", closed = false) {
  cleanup()
  render(
    <div inert={closed || undefined}>
      <FileTree
        data-file-tree-root={root}
        selectedPaths={new Set(paths)}
        expanded={new Set(["src"])}
      >
        <FileTreeFolder path="src" name="src">
          <FileTreeFile path="src/a.ts" name="a.ts" />
        </FileTreeFolder>
      </FileTree>
    </div>
  )
  return listReadingArea().tree
}
const selected = (path?: string, root?: string, closed?: boolean) => {
  const tree = selectedAll(path ? [path] : [], root, closed)
  expect(tree?.length ?? 1).toBe(1)
  return tree?.[0]
}

it("说出文件树里选中的目录和文件；没选中、侧栏收起时不说", () => {
  expect(selected("src")).toEqual({ path: "/p/src", kind: "folder" })
  expect(selected("src/a.ts")).toEqual({ path: "/p/src/a.ts", kind: "file" })
  expect(selected(undefined)).toBeUndefined()
  expect(selected("src", "/p", true)).toBeUndefined()
})

it("选中的就是正在看的文件时不重复说", () => {
  useWorkspaceFileStore.setState({
    fileTabs: [
      { id: "a", kind: "file", title: "a.ts", path: "/p/src/a.ts" } as never,
    ],
    activeFileTabId: "a",
  })
  expect(selected("src/a.ts")).toBeUndefined()
  expect(selected("src")?.path).toBe("/p/src")
})

it("别的设备上的项目给对方的真实路径和设备名", () => {
  useDeviceSnapshotStore.setState({
    devices: [{ id: 3, name: "vps" } as Device],
  })
  expect(selected("src", devicePath(3, "/home/x"))).toEqual({
    path: "/home/x/src",
    kind: "folder",
    device: "vps",
  })
})

it("选中多个时全部说出来，包括正在看的那个", () => {
  useWorkspaceFileStore.setState({
    fileTabs: [
      { id: "a", kind: "file", title: "a.ts", path: "/p/src/a.ts" } as never,
    ],
    activeFileTabId: "a",
  })
  expect(selectedAll(["src", "src/a.ts"])).toEqual([
    { path: "/p/src", kind: "folder" },
    { path: "/p/src/a.ts", kind: "file" },
  ])
})
