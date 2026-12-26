import { act, renderHook } from "@testing-library/react"
import { beforeEach, expect, it, vi } from "vitest"
import type { ReactElement } from "react"
import { useDirectoryPicker } from "./use-directory-picker"

const platform = vi.hoisted(() => ({
  isLocalDesktop: vi.fn(),
  openFileDialog: vi.fn(),
}))
vi.mock("@/lib/platform", () => platform)
vi.mock("@/components/shared/directory-browser-dialog", () => ({
  DirectoryBrowserDialog: () => null,
}))

interface DialogProps {
  open: boolean
  initialPath?: string
  onSelect: (path: string) => void
  onOpenChange: (open: boolean) => void
}

beforeEach(() => vi.clearAllMocks())

it("远程浏览器里打开应用内目录浏览器，选了给路径、关掉给 null", async () => {
  platform.isLocalDesktop.mockReturnValue(false)
  const { result } = renderHook(() => useDirectoryPicker())
  const dialog = () =>
    (result.current.dialog as ReactElement<DialogProps>).props

  let picked!: Promise<string | null>
  act(() => void (picked = result.current.pick({ from: "/srv" })))
  expect(dialog()).toMatchObject({ open: true, initialPath: "/srv" })
  act(() => {
    dialog().onSelect("/srv/app")
    dialog().onOpenChange(false)
  })
  await expect(picked).resolves.toBe("/srv/app")
  expect(dialog().open).toBe(false)

  act(() => void (picked = result.current.pick()))
  act(() => dialog().onOpenChange(false))
  await expect(picked).resolves.toBeNull()
  expect(platform.openFileDialog).not.toHaveBeenCalled()
})

it("桌面用系统目录框", async () => {
  platform.isLocalDesktop.mockReturnValue(true)
  platform.openFileDialog.mockResolvedValue("/home/a")
  const { result } = renderHook(() => useDirectoryPicker())
  await expect(result.current.pick()).resolves.toBe("/home/a")
})
