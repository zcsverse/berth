import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FileWorkspaceHeader } from "@/components/files/file-workspace-header"
import { FileViewerRuntimeProvider } from "@/components/files/file-viewer-runtime"
import { ImagePreview } from "./image-preview"
import type { ImageResourceFileWorkspaceTab } from "@/lib/files/file-workspace-tab"
import { useWorkspaceFileStore } from "@/stores/workspace-file-store"

vi.mock("next-intl", () => ({ useTranslations: () => (key: string) => key }))
vi.mock("@/hooks/use-appearance", () => ({
  useEditorFont: () => ({
    editorWordWrap: false,
    setEditorWordWrap: vi.fn(),
  }),
}))

function makeImageTab(): ImageResourceFileWorkspaceTab {
  return {
    kind: "file",
    dataMode: "resource",
    id: "file:logo.png",
    folderId: null,
    title: "logo.png",
    description: null,
    path: "/repo/logo.png",
    loading: false,
    saveState: "idle",
    saveError: null,
    preview: {
      kind: "image",
      revision: 0,
      blob: new Blob([new Uint8Array([0])], { type: "image/png" }),
    },
    readonly: true,
  }
}

beforeEach(() => {
  useWorkspaceFileStore.getState().reset()
  URL.createObjectURL = vi.fn(() => "blob:image")
  URL.revokeObjectURL = vi.fn()
})
afterEach(() => {
  cleanup()
  useWorkspaceFileStore.getState().reset()
})

describe("ImagePreview shared toolbar controller", () => {
  it("publishes zoom and metadata to the workspace header", async () => {
    const tab = makeImageTab()
    useWorkspaceFileStore.getState().insertFileTab(tab)
    render(
      <FileViewerRuntimeProvider tabId={tab.id}>
        <FileWorkspaceHeader />
        <ImagePreview tab={tab} />
      </FileViewerRuntimeProvider>
    )

    const image = screen.getByRole("img")
    Object.defineProperty(image, "naturalWidth", {
      configurable: true,
      value: 640,
    })
    Object.defineProperty(image, "naturalHeight", {
      configurable: true,
      value: 480,
    })
    fireEvent.load(image)

    await waitFor(() =>
      expect(screen.getByText("imageDimensions: 640 x 480")).toBeTruthy()
    )
    expect(screen.getByText("imageFileSize: 1 B")).toBeTruthy()
    fireEvent.click(screen.getByLabelText("imageZoomIn"))
    await waitFor(() => expect(screen.getByText("125%")).toBeTruthy())

    const scroller = image.closest(".overflow-auto") as HTMLElement
    fireEvent.wheel(scroller, { ctrlKey: true, deltaY: -100 })
    await waitFor(() => expect(screen.getByText("150%")).toBeTruthy())
    fireEvent.wheel(scroller, { ctrlKey: true, deltaY: 100 })
    await waitFor(() => expect(screen.getByText("125%")).toBeTruthy())
  })

  it("renders no image while hidden and revokes the URL on hide", () => {
    const tab = makeImageTab()
    const { rerender } = render(<ImagePreview tab={tab} visible={false} />)
    expect(screen.queryByRole("img")).toBeNull()
    expect(URL.createObjectURL).not.toHaveBeenCalled()

    rerender(<ImagePreview tab={tab} visible />)
    expect(screen.getByRole("img").getAttribute("src")).toBe("blob:image")

    rerender(<ImagePreview tab={tab} visible={false} />)
    expect(screen.queryByRole("img")).toBeNull()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:image")
  })
})
