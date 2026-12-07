import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  BUILTIN_FILE_CREATION_PRESETS,
  createFileFromPreset,
  listFileCreationPresets,
  pluginFileCreationPresets,
  resolvePresetStem,
} from "@/lib/files/file-creation-registry"
import type { PluginEditor } from "@/lib/plugins/plugin-views"

const createFileTreeEntryMock = vi.fn()
const officeCreateDocumentMock = vi.fn()

vi.mock("@/lib/api", () => ({
  createFileTreeEntry: (...args: unknown[]) => createFileTreeEntryMock(...args),
  officeCreateDocument: (...args: unknown[]) =>
    officeCreateDocumentMock(...args),
}))

describe("file-creation-registry", () => {
  beforeEach(() => {
    createFileTreeEntryMock.mockReset()
    officeCreateDocumentMock.mockReset()
  })

  it("enumerates all builtin presets including Office formats", () => {
    const keys = BUILTIN_FILE_CREATION_PRESETS.map((p) => p.key)
    expect(keys).toEqual(["markdown", "notebook", "docx", "pptx", "xlsx"])
    expect(
      BUILTIN_FILE_CREATION_PRESETS.find((p) => p.key === "docx")?.strategy
    ).toEqual({ kind: "office", format: "docx" })
    expect(
      BUILTIN_FILE_CREATION_PRESETS.find((p) => p.key === "pptx")?.strategy
    ).toEqual({ kind: "office", format: "pptx" })
    expect(
      BUILTIN_FILE_CREATION_PRESETS.find((p) => p.key === "xlsx")?.strategy
    ).toEqual({ kind: "office", format: "xlsx" })
  })

  it("merges builtin presets with plugin editor new presets", () => {
    const editors: PluginEditor[] = [
      {
        plugin: "excalidraw",
        id: "board",
        title: { en: "Excalidraw", "zh-CN": "画板" },
        suffixes: [".excalidraw.md", ".excalidraw"],
        new: [
          {
            name: "drawing.excalidraw.md",
            title: { en: "Drawing", "zh-CN": "空白画板" },
          },
        ],
      } as unknown as PluginEditor,
    ]

    const pluginPresets = pluginFileCreationPresets(editors, "zh-CN")
    expect(pluginPresets).toEqual([
      {
        key: "excalidraw/board/drawing.excalidraw.md",
        label: "空白画板",
        stem: "drawing",
        ext: ".excalidraw.md",
        strategy: { kind: "empty" },
      },
    ])

    const all = listFileCreationPresets({
      editors,
      locale: "en",
      translateBuiltin: (key) => `i18n:${key}`,
    })
    expect(all.map((p) => p.key)).toEqual([
      "markdown",
      "notebook",
      "docx",
      "pptx",
      "xlsx",
      "excalidraw/board/drawing.excalidraw.md",
    ])
    expect(all[2].label).toBe("i18n:docx")
    expect(all[5].label).toBe("Drawing")
  })

  it("resolves stem from user input and strips matching extension", () => {
    const docx = BUILTIN_FILE_CREATION_PRESETS.find((p) => p.key === "docx")!
    expect(resolvePresetStem(docx, "")).toBe("document")
    expect(resolvePresetStem(docx, "report")).toBe("report")
    expect(resolvePresetStem(docx, "report.docx")).toBe("report")
    expect(resolvePresetStem(docx, "report.DOCX")).toBe("report")
    expect(resolvePresetStem(docx, ".docx")).toBe("document")
  })

  it("creates unique Office document via officeCreateDocument with auto-increment on already_exists", async () => {
    officeCreateDocumentMock
      .mockRejectedValueOnce({ code: "already_exists", message: "exists" })
      .mockResolvedValueOnce({
        path: "document-2.docx",
        format: "docx",
        mtimeMs: 1234,
      })

    const docx = BUILTIN_FILE_CREATION_PRESETS.find((p) => p.key === "docx")!
    const created = await createFileFromPreset("/workspace", docx)

    expect(created).toBe("/workspace/document-2.docx")
    expect(officeCreateDocumentMock).toHaveBeenNthCalledWith(
      1,
      "/workspace",
      "document.docx",
      { format: "docx" }
    )
    expect(officeCreateDocumentMock).toHaveBeenNthCalledWith(
      2,
      "/workspace",
      "document-2.docx",
      { format: "docx" }
    )
    expect(createFileTreeEntryMock).not.toHaveBeenCalled()
  })

  it("creates empty text file preset via createFileTreeEntry", async () => {
    createFileTreeEntryMock.mockResolvedValueOnce("notes.md")
    const md = BUILTIN_FILE_CREATION_PRESETS.find((p) => p.key === "markdown")!
    const created = await createFileFromPreset("/workspace", md, "notes.md")

    expect(created).toBe("/workspace/notes.md")
    expect(createFileTreeEntryMock).toHaveBeenCalledWith(
      "/workspace",
      "",
      "notes.md",
      "file"
    )
    expect(officeCreateDocumentMock).not.toHaveBeenCalled()
  })
})
