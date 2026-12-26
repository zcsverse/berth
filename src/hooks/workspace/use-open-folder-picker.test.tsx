import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"
import enMessages from "@/i18n/messages/en.json"
import {
  useOpenFolderPicker,
  type AddProjectTarget,
} from "./use-open-folder-picker"

const mocks = vi.hoisted(() => ({
  openFolderInWorkspace: vi.fn(async () => {}),
  addProjectToDevice: vi.fn(async () => true),
  listRemoteDirs: vi.fn(),
  projectMemberOp: vi.fn(async () => {}),
  deviceNode: vi.fn(async () => null),
  call: vi.fn(),
  refreshProjectMembers: vi.fn(async () => {}),
  localDesktop: false,
  openFileDialog: vi.fn(async () => "/home/me/shop"),
}))

vi.mock("@/lib/api", () => ({
  openFolderInWorkspace: mocks.openFolderInWorkspace,
}))
vi.mock("@/lib/platform", () => ({
  isLocalDesktop: () => mocks.localDesktop,
  openFileDialog: mocks.openFileDialog,
}))
vi.mock("@/lib/devices", () => ({ deviceNode: mocks.deviceNode }))
vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: mocks.call }),
}))
vi.mock("@/components/devices/device-actions", () => ({
  addProjectToDevice: mocks.addProjectToDevice,
  listRemoteDirs: mocks.listRemoteDirs,
  joinRemotePath: (base: string, name: string) => `${base}/${name}`,
}))
vi.mock("@/components/devices/devices", () => ({
  useDeviceErrorText: () => (message: string) => message,
}))
vi.mock("@/components/sidebar/untracked-checkouts", () => ({
  projectMemberOp: mocks.projectMemberOp,
}))
vi.mock("@/stores/app-workspace-store", () => ({
  useAppWorkspaceStore: {
    getState: () => ({ refreshProjectMembers: mocks.refreshProjectMembers }),
  },
}))

function Picker({ target }: { target?: AddProjectTarget }) {
  const { openFolderPicker, browserDialog } = useOpenFolderPicker()
  return (
    <>
      <button onClick={() => void openFolderPicker(target)}>open</button>
      {browserDialog}
    </>
  )
}

const show = (target?: AddProjectTarget) => {
  render(
    <NextIntlClientProvider locale="en" messages={enMessages}>
      <Picker target={target} />
    </NextIntlClientProvider>
  )
  fireEvent.click(screen.getByText("open"))
}

const pick = async (path: string) => {
  const input = await screen.findByDisplayValue("/home/peer")
  fireEvent.change(input, { target: { value: path } })
  fireEvent.click(screen.getByRole("button", { name: "Select" }))
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.localDesktop = false
  mocks.listRemoteDirs.mockResolvedValue({ path: "/home/peer", dirs: ["a"] })
  mocks.call.mockResolvedValue([])
})

describe("useOpenFolderPicker", () => {
  it("adds to another device as a new space without its app window", async () => {
    mocks.localDesktop = true
    show({ device: 3, title: "Add project · peer" })
    expect(await screen.findByText("Add project · peer")).toBeTruthy()
    await pick("/srv/app")
    await waitFor(() =>
      expect(mocks.addProjectToDevice).toHaveBeenCalledWith(3, "/srv/app")
    )
    expect(mocks.openFileDialog).not.toHaveBeenCalled()
    expect(mocks.call).not.toHaveBeenCalled()
  })

  it("joins an existing space on another device only after the path checks out", async () => {
    mocks.call.mockRejectedValueOnce(new Error("no such directory"))
    show({ device: 3, spaceFolderId: -3000007, title: "t" })
    await pick("/srv/app")
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "no such directory"
    )
    expect(mocks.projectMemberOp).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole("button", { name: "Select" }))
    await waitFor(() =>
      expect(mocks.projectMemberOp).toHaveBeenCalledWith(-3000007, "join", {
        path: "/srv/app",
      })
    )
    expect(mocks.call).toHaveBeenLastCalledWith(
      "list_directory_entries",
      { path: "/srv/app" },
      { device: 3 }
    )
    await waitFor(() => expect(mocks.deviceNode).toHaveBeenCalledWith(3))
    expect(mocks.addProjectToDevice).not.toHaveBeenCalled()
  })

  it("uses the system picker on the local desktop and joins the given space", async () => {
    mocks.localDesktop = true
    show({ device: 0, spaceFolderId: 7, title: "t" })
    await waitFor(() =>
      expect(mocks.projectMemberOp).toHaveBeenCalledWith(7, "join", {
        path: "/home/me/shop",
      })
    )
    await waitFor(() =>
      expect(mocks.refreshProjectMembers).toHaveBeenCalledWith(7)
    )
    expect(mocks.openFolderInWorkspace).not.toHaveBeenCalled()
  })
})
