import { act, fireEvent, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import enMessages from "@/i18n/messages/en.json"
import type { FolderDetail } from "@/lib/types"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useRemoveProject, type RemoveMode } from "./remove-project-dialog"

const mocks = vi.hoisted(() => ({
  terminals: [] as Record<string, unknown>[],
  threads: [] as Record<string, unknown>[],
  changes: 0,
  remove: vi.fn(async () => {}),
}))

vi.mock("@/lib/terminal/terminal-inventory-query", () => ({
  refreshTerminalInventory: async () => mocks.terminals,
}))
vi.mock("@/lib/agent/berth-group", () => ({
  listGlobalThreads: async () => ({
    ok: true,
    result: { threads: mocks.threads },
  }),
}))
vi.mock("@/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api")>()),
  gitStatus: async () => Array.from({ length: mocks.changes }, () => ({})),
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabActions: () => ({ closeTabsByFolder: vi.fn() }),
}))

const folder = (id: number, path: string) =>
  ({
    id,
    name: path.split("/").pop(),
    path,
    project_id: 1,
    project: { name: "repo", main_folder_id: 1 },
  }) as unknown as FolderDetail

function Harness({ id, mode }: { id: number; mode: RemoveMode }) {
  const { requestRemove, removeDialog } = useRemoveProject()
  return (
    <>
      <button onClick={() => requestRemove(id, mode)}>go</button>
      {removeDialog}
    </>
  )
}

async function open(id: number, mode: RemoveMode = "delete") {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <Harness id={id} mode={mode} />
    </NextIntlClientProvider>
  )
  await act(async () => {
    fireEvent.click(screen.getByText("go"))
  })
}

const m = enMessages.ProjectMembers

beforeEach(() => {
  mocks.terminals = []
  mocks.threads = []
  mocks.changes = 0
  mocks.remove.mockClear()
  useAppWorkspaceStore.setState({
    allFolders: [folder(1, "/repo"), folder(2, "/repo-wt")],
    removeFolderFromWorkspace: mocks.remove,
  })
})

describe("useRemoveProject — deleting a worktree", () => {
  it("refuses while an agent runs in the worktree", async () => {
    mocks.terminals = [
      {
        terminalId: "t",
        folderId: 1,
        agentId: "claude",
        status: "running",
        cwd: "/repo-wt/src",
        initialCwd: "/repo-wt",
      },
    ]
    await open(2)

    expect(await screen.findByText(m.gotIt)).toBeTruthy()
    expect(screen.queryByText(enMessages.Folder.common.confirm)).toBeNull()
  })

  it("asks before discarding uncommitted changes, then forces the delete", async () => {
    mocks.changes = 3
    await open(2)

    expect(
      await screen.findByText(/has 3 uncommitted changes; deleting discards/)
    ).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByText(enMessages.Folder.common.confirm))
    })
    expect(mocks.remove).toHaveBeenCalledWith(2, true, true)
  })

  it("refuses while an expert conversation runs in the worktree, not when it is idle or elsewhere", async () => {
    mocks.threads = [
      { name: "a", title: "Fix", cwd: "/repo-wt/src", status: "running" },
      { name: "b", title: "Old", cwd: "/repo-wt", status: "idle" },
      { name: "c", title: "Else", cwd: "/repo-wt2", status: "running" },
    ]
    await open(2)

    expect(await screen.findByText(/expert conversations: Fix\)/)).toBeTruthy()
    expect(screen.queryByText(enMessages.Folder.common.confirm)).toBeNull()
  })
})
