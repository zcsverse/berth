import { render, waitFor } from "@testing-library/react"
import { expect, it, vi } from "vitest"

import { FOLDERS_CHANGED_EVENT } from "@/lib/api"
import { WorkspaceOpenFolderListener } from "./workspace-open-folder-listener"

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (payload: unknown) => unknown>(),
  dispose: vi.fn(),
  fetchFolders: vi.fn(async () => {}),
  closeTabsByFolder: vi.fn(),
}))

vi.mock("@/lib/platform", () => ({
  subscribe: async (event: string, handler: (payload: unknown) => unknown) => {
    mocks.handlers.set(event, handler)
    return mocks.dispose
  },
}))
vi.mock("@/stores/app-workspace-store", () => ({
  useAppWorkspaceStore: {
    getState: () => ({ fetchFolders: mocks.fetchFolders }),
  },
}))
vi.mock("@/contexts/tab-context", () => ({
  useTabStore: {
    getState: () => ({ closeTabsByFolder: mocks.closeTabsByFolder }),
  },
}))
vi.mock("@/components/sidebar/untracked-checkouts", () => ({
  MEMBERS_CHANGED: "members-changed",
}))

it("reloads the list and closes tabs of removed projects", async () => {
  const members = vi.fn()
  window.addEventListener("members-changed", members)
  const view = render(<WorkspaceOpenFolderListener />)
  await waitFor(() => expect(mocks.handlers.size).toBe(2))

  await mocks.handlers.get(FOLDERS_CHANGED_EVENT)!({ removed: [7] })
  expect(mocks.fetchFolders).toHaveBeenCalledOnce()
  expect(mocks.closeTabsByFolder.mock.calls).toEqual([[7]])
  expect(members).toHaveBeenCalledOnce()

  view.unmount()
  expect(mocks.dispose).toHaveBeenCalledTimes(2)
})
