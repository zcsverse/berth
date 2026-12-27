import { render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { MeshDialog } from "@/components/devices/mesh-dialog"
import { meshSetController, meshStatus, type MeshStatus } from "@/lib/devices"

vi.mock("@/lib/devices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/devices")>()),
  meshStatus: vi.fn(),
  meshSetController: vi.fn(),
}))

const peer = (name: string, controller?: boolean) => ({
  node_id: name,
  name,
  os: "linux",
  arch: "x86_64",
  version: "0.46.0",
  online: true,
  last_seen: 0,
  relay_url: "",
  controller,
})

function show(patch: Partial<MeshStatus>) {
  vi.mocked(meshStatus).mockResolvedValue({
    joined: true,
    nodeId: "self",
    deviceName: "self",
    hubUrl: "https://hub.example.com",
    relayUrl: null,
    controller: true,
    assignableRoles: true,
    peers: [peer("self", true), peer("laptop", false)],
    ...patch,
  })
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <MeshDialog open onOpenChange={() => {}} />
    </NextIntlClientProvider>
  )
}

beforeEach(() => {
  vi.mocked(meshSetController).mockReset().mockResolvedValue(null)
})

it("lets a managing device change another device, but not itself", async () => {
  const user = userEvent.setup()
  show({})
  const toggle = await screen.findByRole("switch", { name: /laptop/ })
  expect(screen.getAllByRole("switch")).toHaveLength(1)
  await user.click(toggle)
  expect(meshSetController).toHaveBeenCalledWith("laptop", true)
  // 改完重新核对；期间不清空面板。
  await waitFor(() => expect(meshStatus).toHaveBeenCalledTimes(2))
  expect(screen.getByText("laptop")).toBeInTheDocument()
})

it.each([
  ["a member device", { controller: false }],
  ["an old hub", { assignableRoles: undefined }],
])("only shows roles on %s", async (_, patch) => {
  show(patch)
  expect(await screen.findByText("laptop")).toBeInTheDocument()
  expect(screen.getByText("Member")).toBeInTheDocument()
  expect(screen.queryByRole("switch")).toBeNull()
})
