import { describe, expect, it, vi, beforeEach } from "vitest"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  type ReactNode,
} from "react"
import { OfficeDocumentViewer } from "../office-document-viewer"

const mockCall = vi.fn()
const mockReportSelection = vi.fn()
const mockRegisterDocument = vi.fn()
const mockDocxSave = vi.fn()
const mockDocxLoad = vi.fn()
const mockDocxExec = vi.fn(() => ({ ok: true }))
const mockDocxFocus = vi.fn()
const mockPptxSave = vi.fn()
const mockPptxLoad = vi.fn()
const mockToastError = vi.fn()

let mockCurrentLocale = "en"
let lastDocxProviderI18n: unknown = null
let lastDocxMode: string | undefined = undefined
let lastPptxLocale: unknown = null

let envelopeListener:
  | ((envelope: { changed_paths?: string[] }) => void)
  | null = null

let mockDocxOnChange:
  | ((change: {
      source?: "load" | "refresh" | "recovery"
      revision: number
    }) => void)
  | null = null
let mockDocxSelectionListener: (() => void) | null = null
let mockDocxSelectionRange: {
  anchor: { blockId: string; offset: number }
  head: { blockId: string; offset: number }
} | null = null

let mockPptxOnChange: ((editor: unknown) => void) | null = null
let mockPptxSnapshot: {
  status: "ready"
  revision: number
  currentSlide: number
  selection:
    | { kind: "none" }
    | { kind: "shapes"; nodeIds: string[] }
    | { kind: "text"; nodeId: string }
  shapes: Array<{
    nodeId: string
    name: string
    kind: "shape"
    hidden: boolean
  }>
} = {
  status: "ready",
  revision: 1,
  currentSlide: 0,
  selection: { kind: "none" },
  shapes: [{ nodeId: "2", name: "Title 1", kind: "shape", hidden: false }],
}

vi.mock("@pptx-editor.dev/react", () => {
  const MockPptxEditor = forwardRef(function MockPptxEditor(
    props: {
      document?: Uint8Array
      locale?: unknown
      onReady?: (editor: unknown) => void
      onChange?: (editor: unknown) => void
    },
    ref
  ) {
    mockPptxOnChange = props.onChange ?? null
    lastPptxLocale = props.locale ?? null

    const instance = {
      snapshot: () => mockPptxSnapshot,
    }

    useImperativeHandle(
      ref,
      () => ({
        save: () => mockPptxSave(),
        load: async (bytes: Uint8Array) => {
          mockPptxLoad(bytes)
          return { ok: true }
        },
        getEditor: () => instance,
        focus: () => {},
        exec: () => ({ ok: true }),
        snapshot: () => mockPptxSnapshot,
      }),
      // eslint-disable-next-line react-hooks/exhaustive-deps
      []
    )

    useEffect(() => {
      props.onReady?.(instance)
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    return <div data-testid="native-pptx-editor">Native PPTX Editor</div>
  })

  return { PptxEditor: MockPptxEditor }
})

vi.mock("@docx-editor.dev/react", () => {
  const MockDocxEditor = forwardRef(function MockDocxEditor(
    props: {
      document?: ArrayBuffer
      mode?: string
      i18n?: unknown
      onReady?: (editor: unknown) => void
      onChange?: (change: {
        source?: "load" | "refresh" | "recovery"
        revision: number
      }) => void
      onSave?: () => void
    },
    ref
  ) {
    mockDocxOnChange = props.onChange ?? null
    lastDocxMode = props.mode

    useImperativeHandle(
      ref,
      () => ({
        save: async () => mockDocxSave(),
        load: (doc: ArrayBuffer) => mockDocxLoad(doc),
        getDocumentHandle: () => null,
        getEditor: () => null,
        focus: () => mockDocxFocus(),
        exec: (cmd: unknown) => mockDocxExec(cmd),
        snapshot: () => ({}),
      }),
      []
    )

    useEffect(() => {
      props.onReady?.({
        focus: () => mockDocxFocus(),
        exec: (cmd: unknown) => mockDocxExec(cmd),
        on: (event: string, cb: () => void) => {
          if (event === "selectionChange") {
            mockDocxSelectionListener = cb
          }
          return () => {
            if (event === "selectionChange") {
              mockDocxSelectionListener = null
            }
          }
        },
        getSelectionRange: () => mockDocxSelectionRange,
        getParagraphs: () => [
          { blockId: "b1", text: "Original paragraph text" },
          { blockId: "b2", text: "Second paragraph" },
        ],
        getParagraphText: (id: string) =>
          id === "b1"
            ? { blockId: "b1", text: "Original paragraph text" }
            : null,
      })
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [])

    return (
      <div data-testid="native-docx-editor">
        <div
          className="docx-pages"
          contentEditable
          suppressContentEditableWarning
        >
          Native DOCX Editor
        </div>
      </div>
    )
  })

  const MockLocaleProvider = ({
    i18n,
    children,
  }: {
    i18n?: unknown
    children: ReactNode
  }) => {
    useEffect(() => {
      lastDocxProviderI18n = i18n ?? null
    }, [i18n])
    return <>{children}</>
  }

  return { DocxEditor: MockDocxEditor, LocaleProvider: MockLocaleProvider }
})

vi.mock("@/lib/notify", () => ({
  toast: { error: (message: string) => mockToastError(message) },
}))

vi.mock("next-themes", () => ({
  useTheme: () => ({ resolvedTheme: "light" }),
}))

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ call: mockCall }),
}))

vi.mock("next-intl", () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => mockCurrentLocale,
}))

vi.mock("@/pointer/provider", () => ({
  useOptionalPointer: () => ({
    reportSelection: mockReportSelection,
  }),
}))

vi.mock("@/contexts/document-context", () => ({
  useDocumentContext: () => ({
    registerDocument: mockRegisterDocument,
  }),
}))

vi.mock("@/hooks/workspace/use-workspace-state-store", () => ({
  useWorkspaceStateStore: () => ({
    subscribeEnvelopes: (
      cb: (envelope: { changed_paths?: string[] }) => void
    ) => {
      envelopeListener = cb
      return () => {
        envelopeListener = null
      }
    },
  }),
}))

vi.mock("@/components/files/file-viewer-runtime", async () => {
  const actual = await vi.importActual<
    typeof import("@/components/files/file-viewer-runtime")
  >("@/components/files/file-viewer-runtime")
  return {
    ...actual,
    FileViewerToolbar: ({ children }: { children: ReactNode }) => (
      <div data-testid="office-toolbar">{children}</div>
    ),
    FileTabButton: ({
      label,
      onClick,
    }: {
      label: string
      onClick: () => void
    }) => (
      <button type="button" onClick={onClick}>
        {label}
      </button>
    ),
    useCtrlWheelZoom: () => {},
  }
})

describe("OfficeDocumentViewer", () => {
  beforeEach(() => {
    mockCall.mockReset()
    mockReportSelection.mockReset()
    mockRegisterDocument.mockReset()
    mockDocxSave.mockReset()
    mockDocxLoad.mockReset()
    mockDocxExec.mockReset()
    mockDocxExec.mockReturnValue({ ok: true })
    mockDocxFocus.mockReset()
    mockPptxSave.mockReset()
    mockPptxLoad.mockReset()
    mockToastError.mockReset()
    mockCurrentLocale = "en"
    lastDocxProviderI18n = null
    lastDocxMode = undefined
    lastPptxLocale = null
    envelopeListener = null
    mockDocxOnChange = null
    mockDocxSelectionListener = null
    mockDocxSelectionRange = null
    mockPptxOnChange = null
    mockPptxSnapshot = {
      status: "ready",
      revision: 1,
      currentSlide: 0,
      selection: { kind: "none" },
      shapes: [{ nodeId: "2", name: "Title 1", kind: "shape", hidden: false }],
    }
  })

  it("renders PPTX with native @pptx-editor.dev/react, reports selection, saves binary atomically on Ctrl+S, and runs plugin actions", async () => {
    let currentMtime = 1700000000000
    const savedPayload = new TextEncoder().encode("PK-updated-pptx")
    mockPptxSave.mockReturnValue(savedPayload)

    mockCall.mockImplementation(async (cmd: string) => {
      if (cmd === "office_list_actions") {
        return [
          {
            toolId: "demo-tool",
            toolName: "Demo",
            id: "indent",
            label: { en: "Indent 2 chars", "zh-CN": "首行缩进" },
            extensions: ["pptx"],
          },
        ]
      }
      if (cmd === "office_read_binary") {
        return { base64: btoa("PK-initial-pptx"), mtimeMs: currentMtime }
      }
      if (cmd === "office_inspect_document") {
        return {
          format: "pptx",
          summary: { slides: 2 },
          items: [
            { path: "/slide[1]", kind: "slide", text: "Title 1" },
            { path: "/slide[2]", kind: "slide", text: "Title 2" },
          ],
          truncated: false,
          mtimeMs: currentMtime,
        }
      }
      if (cmd === "office_save_document_base64") {
        currentMtime += 5000
        return { mtimeMs: currentMtime }
      }
      if (cmd === "office_run_action") {
        currentMtime += 5000
        return { stdout: "ok", stderr: "", mtimeMs: currentMtime }
      }
      return null
    })

    render(
      <OfficeDocumentViewer
        rootPath="/workspace"
        relPath="deck.pptx"
        absolutePath="/workspace/deck.pptx"
        title="deck.pptx"
        visible
        active
      />
    )

    expect(await screen.findByTestId("native-pptx-editor")).toBeInTheDocument()

    // 模拟选中第 1 页形状，上报 pointer 引用给 Agent
    act(() => {
      mockPptxSnapshot = {
        ...mockPptxSnapshot,
        selection: { kind: "shapes", nodeIds: ["2"] },
      }
      mockPptxOnChange?.({ snapshot: () => mockPptxSnapshot })
    })
    expect(mockReportSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        excerpt: "Slide 1: Title 1",
        source: expect.objectContaining({
          identity: { type: "file", path: "/workspace/deck.pptx" },
          span: { unit: "office", paths: ["/slide[1]/shape[@id=2]"] },
        }),
      })
    )

    // 模拟编辑幻灯片（revision 递增）→ 显示保存按钮
    act(() => {
      mockPptxSnapshot = {
        ...mockPptxSnapshot,
        revision: 2,
      }
      mockPptxOnChange?.({ snapshot: () => mockPptxSnapshot })
    })
    expect(await screen.findByLabelText("toolbar.save")).toBeInTheDocument()

    // Ctrl+S 原子保存 .pptx
    fireEvent.keyDown(window, { key: "s", ctrlKey: true })
    await waitFor(() => {
      expect(mockPptxSave).toHaveBeenCalledTimes(1)
      expect(mockCall).toHaveBeenCalledWith("office_save_document_base64", {
        rootPath: "/workspace",
        path: "deck.pptx",
        base64: btoa("PK-updated-pptx"),
        expectedMtimeMs: 1700000000000,
      })
    })

    // 保存后脏状态清除
    await waitFor(() => {
      expect(screen.queryByLabelText("toolbar.save")).not.toBeInTheDocument()
    })

    // 点击插件动作按钮，携带当前选中元素路径
    fireEvent.click(screen.getByText("Indent 2 chars"))
    await waitFor(() => {
      expect(mockCall).toHaveBeenCalledWith("office_run_action", {
        rootPath: "/workspace",
        path: "deck.pptx",
        toolId: "demo-tool",
        actionId: "indent",
        paths: ["/slide[1]/shape[@id=2]"],
      })
    })
  })

  it("renders DOCX with native @docx-editor.dev/react, saves binary atomically on Ctrl+S, reports selection, and guards external conflicts", async () => {
    let currentMtime = 1700000000000
    const savedPayload = new TextEncoder().encode("PK-updated-docx")
    mockDocxSave.mockResolvedValue(savedPayload.buffer)

    mockCall.mockImplementation(async (cmd: string) => {
      if (cmd === "office_list_actions") return []
      if (cmd === "office_read_binary") {
        return { base64: btoa("PK-initial-docx"), mtimeMs: currentMtime }
      }
      if (cmd === "office_inspect_document") {
        return {
          format: "docx",
          summary: { paragraphs: 2 },
          items: [
            {
              path: "/body/p[1]",
              kind: "paragraph",
              text: "Original paragraph text",
            },
          ],
          truncated: false,
          mtimeMs: currentMtime,
        }
      }
      if (cmd === "office_save_document_base64") {
        currentMtime += 5000
        return { mtimeMs: currentMtime }
      }
      return null
    })

    render(
      <OfficeDocumentViewer
        rootPath="/workspace"
        relPath="report.docx"
        absolutePath="/workspace/report.docx"
        title="report.docx"
        visible
        active
      />
    )

    expect(await screen.findByTestId("native-docx-editor")).toBeInTheDocument()
    expect(lastDocxMode).toBe("edit")

    // 模拟拖选文字，上报 pointer 引用给 Agent
    act(() => {
      mockDocxSelectionRange = {
        anchor: { blockId: "b1", offset: 0 },
        head: { blockId: "b1", offset: 8 },
      }
      mockDocxSelectionListener?.()
    })
    expect(mockReportSelection).toHaveBeenCalledWith(
      expect.objectContaining({
        excerpt: "Original",
        source: expect.objectContaining({
          identity: { type: "file", path: "/workspace/report.docx" },
          span: { unit: "office", paths: ["/body/p[1]"] },
        }),
      })
    )

    // 模拟用户输入变更 → 标记脏状态并显示保存按钮
    act(() => {
      mockDocxOnChange?.({ revision: 2 })
    })
    expect(await screen.findByLabelText("toolbar.save")).toBeInTheDocument()

    // 外部变更时存在未保存修改 → 弹出冲突确认弹窗
    act(() => {
      envelopeListener?.({ changed_paths: ["report.docx"] })
    })
    expect(
      await screen.findByText("externalConflictDialog.title")
    ).toBeInTheDocument()

    // 选择保留本地，按 Ctrl+S 强制原子写盘
    fireEvent.click(screen.getByText("externalConflictDialog.keepLocal"))
    fireEvent.keyDown(window, { key: "s", ctrlKey: true })

    await waitFor(() => {
      expect(mockDocxSave).toHaveBeenCalledTimes(1)
      expect(mockCall).toHaveBeenCalledWith("office_save_document_base64", {
        rootPath: "/workspace",
        path: "report.docx",
        base64: btoa("PK-updated-docx"),
        expectedMtimeMs: null,
      })
    })

    // 保存后脏状态清除，保存按钮隐藏
    await waitFor(() => {
      expect(screen.queryByLabelText("toolbar.save")).not.toBeInTheDocument()
    })
  })

  it("save failures toast the localized text, not the backend's English", async () => {
    mockDocxSave.mockResolvedValue(new TextEncoder().encode("PK").buffer)
    mockCall.mockImplementation(async (cmd: string) => {
      if (cmd === "office_list_actions") return []
      if (cmd === "office_read_binary")
        return { base64: btoa("PK"), mtimeMs: 1 }
      if (cmd === "office_inspect_document") {
        return {
          format: "docx",
          summary: { paragraphs: 0 },
          items: [],
          truncated: false,
          mtimeMs: 1,
        }
      }
      if (cmd === "office_save_document_base64") {
        throw {
          code: "invalid_input",
          message: "document too large",
          i18n_key: "office.errors.tooLarge",
        }
      }
      return null
    })
    render(
      <OfficeDocumentViewer
        rootPath="/workspace"
        relPath="big.docx"
        absolutePath="/workspace/big.docx"
        title="big.docx"
        visible
        active
      />
    )
    await screen.findByTestId("native-docx-editor")
    act(() => {
      mockDocxOnChange?.({ revision: 2 })
    })
    await screen.findByLabelText("toolbar.save")
    fireEvent.keyDown(window, { key: "s", ctrlKey: true })
    await waitFor(() =>
      expect(mockToastError).toHaveBeenCalledWith("errors.tooLarge")
    )
  })

  it("renders XLSX sheets, switches sheets, and protects dirty edits with conflict dialog", async () => {
    mockCall.mockImplementation(
      async (cmd: string, args: Record<string, unknown>) => {
        if (cmd === "office_list_actions") return []
        if (cmd === "office_inspect_document") {
          return {
            format: "xlsx",
            summary: { sheets: 2 },
            items: [
              {
                path: "/sheet[Summary]",
                kind: "sheet",
                label: "Summary",
                text: "Item | Cost",
              },
              {
                path: "/sheet[Notes]",
                kind: "sheet",
                label: "Notes",
                text: "OK",
              },
            ],
            truncated: false,
            mtimeMs: 1700000000000,
          }
        }
        if (cmd === "office_read_document") {
          if (args.targetPath === "/sheet[Notes]") {
            return {
              format: "xlsx",
              items: [
                {
                  path: "/sheet[Notes]/cell[A1]",
                  kind: "cell",
                  text: "Note text",
                },
              ],
            }
          }
          return {
            format: "xlsx",
            items: [
              { path: "/sheet[Summary]/cell[A1]", kind: "cell", text: "Item" },
              { path: "/sheet[Summary]/cell[B2]", kind: "cell", text: "1200" },
            ],
          }
        }
        return null
      }
    )

    render(
      <OfficeDocumentViewer
        rootPath="/workspace"
        relPath="budget.xlsx"
        absolutePath="/workspace/budget.xlsx"
        title="budget.xlsx"
        visible
        active
      />
    )

    const cell = await screen.findByText("1200")
    fireEvent.doubleClick(cell)
    const input = screen.getByDisplayValue("1200")
    fireEvent.change(input, { target: { value: "1500" } })
    fireEvent.blur(input)

    // 外部文件变更时（当前有未保存修改）弹出冲突对话框
    expect(envelopeListener).not.toBeNull()
    act(() => {
      envelopeListener?.({ changed_paths: ["budget.xlsx"] })
    })

    expect(
      await screen.findByText("externalConflictDialog.title")
    ).toBeInTheDocument()

    // 选择重载后恢复磁盘版本
    fireEvent.click(screen.getByText("externalConflictDialog.reload"))
    await waitFor(() => {
      expect(
        screen.queryByText("externalConflictDialog.title")
      ).not.toBeInTheDocument()
    })

    // 切换至 Notes 工作表
    fireEvent.click(screen.getByRole("tab", { name: "Notes" }))
    expect(await screen.findByText("Note text")).toBeInTheDocument()
  })

  it("passes localized zh-CN catalogs to DOCX and PPTX editors when Berth locale is zh-CN", async () => {
    mockCurrentLocale = "zh-CN"
    mockCall.mockImplementation(async (cmd: string) => {
      if (cmd === "office_list_actions") return []
      if (cmd === "office_read_binary") {
        return { base64: btoa("PK-binary"), mtimeMs: 1700000000000 }
      }
      return null
    })

    const { unmount } = render(
      <OfficeDocumentViewer
        rootPath="/workspace"
        relPath="zh-doc.docx"
        absolutePath="/workspace/zh-doc.docx"
        title="zh-doc.docx"
        visible
        active
      />
    )
    expect(await screen.findByTestId("native-docx-editor")).toBeInTheDocument()
    expect(lastDocxProviderI18n).toBeTruthy()
    expect((lastDocxProviderI18n as { _lang?: string })._lang).toBe("zh-CN")
    unmount()

    render(
      <OfficeDocumentViewer
        rootPath="/workspace"
        relPath="zh-deck.pptx"
        absolutePath="/workspace/zh-deck.pptx"
        title="zh-deck.pptx"
        visible
        active
      />
    )
    expect(await screen.findByTestId("native-pptx-editor")).toBeInTheDocument()
    expect(lastPptxLocale).toBeTruthy()
  })

  it("displays localized error state for encrypted/legacy Office files", async () => {
    mockCall.mockImplementation(async (cmd: string) => {
      if (cmd === "office_list_actions") return []
      if (cmd === "office_read_binary") {
        throw {
          code: "invalid_input",
          message: "encrypted document",
          i18n_key: "office.errors.encryptedOrLegacy",
        }
      }
      return null
    })

    render(
      <OfficeDocumentViewer
        rootPath="/workspace"
        relPath="secret.docx"
        absolutePath="/workspace/secret.docx"
        title="secret.docx"
        visible
        active
      />
    )

    expect(
      await screen.findByText("errors.encryptedOrLegacy")
    ).toBeInTheDocument()
  })

  describe("plugin actions with unsaved edits", () => {
    const action = {
      toolId: "demo-tool",
      toolName: "Demo",
      id: "indent",
      label: { en: "Indent 2 chars", "zh-CN": "首行缩进" },
      extensions: ["docx"],
    }

    function mockDocxBackend(saveImpl: () => unknown) {
      mockCall.mockImplementation(async (cmd: string) => {
        if (cmd === "office_list_actions") return [action]
        if (cmd === "office_read_binary") {
          return { base64: btoa("PK-initial-docx"), mtimeMs: 1700000000000 }
        }
        if (cmd === "office_inspect_document") {
          return { format: "docx", summary: {}, items: [], truncated: false }
        }
        if (cmd === "office_save_document_base64") return saveImpl()
        if (cmd === "office_run_action") {
          return { stdout: "ok", stderr: "", mtimeMs: 1700000010000 }
        }
        return null
      })
    }

    async function renderDirtyDocx() {
      render(
        <OfficeDocumentViewer
          rootPath="/workspace"
          relPath="report.docx"
          absolutePath="/workspace/report.docx"
          title="report.docx"
          visible
          active
        />
      )
      expect(
        await screen.findByTestId("native-docx-editor")
      ).toBeInTheDocument()
      act(() => {
        mockDocxOnChange?.({ revision: 2 })
      })
      expect(await screen.findByLabelText("toolbar.save")).toBeInTheDocument()
    }

    const callIndex = (cmd: string) =>
      mockCall.mock.calls.findIndex(([name]) => name === cmd)

    it("saves dirty edits before running the action", async () => {
      mockDocxSave.mockResolvedValue(
        new TextEncoder().encode("PK-updated-docx").buffer
      )
      mockDocxBackend(() => ({ mtimeMs: 1700000005000 }))
      await renderDirtyDocx()

      fireEvent.click(await screen.findByText("Indent 2 chars"))
      await waitFor(() => {
        expect(callIndex("office_run_action")).toBeGreaterThan(-1)
      })
      expect(mockDocxSave).toHaveBeenCalledTimes(1)
      expect(mockCall).toHaveBeenCalledWith("office_save_document_base64", {
        rootPath: "/workspace",
        path: "report.docx",
        base64: btoa("PK-updated-docx"),
        expectedMtimeMs: 1700000000000,
      })
      expect(callIndex("office_save_document_base64")).toBeLessThan(
        callIndex("office_run_action")
      )
    })

    it("aborts the action and stays dirty when saving fails", async () => {
      mockDocxSave.mockResolvedValue(
        new TextEncoder().encode("PK-updated-docx").buffer
      )
      mockDocxBackend(() => {
        throw { code: "io", message: "disk full" }
      })
      await renderDirtyDocx()

      fireEvent.click(await screen.findByText("Indent 2 chars"))
      await waitFor(() => {
        expect(mockToastError).toHaveBeenCalledWith("disk full")
      })
      expect(callIndex("office_run_action")).toBe(-1)
      expect(screen.getByLabelText("toolbar.save")).toBeInTheDocument()
    })

    it("runs the action directly when there are no unsaved edits", async () => {
      mockDocxBackend(() => ({ mtimeMs: 1700000005000 }))
      render(
        <OfficeDocumentViewer
          rootPath="/workspace"
          relPath="report.docx"
          absolutePath="/workspace/report.docx"
          title="report.docx"
          visible
          active
        />
      )
      expect(
        await screen.findByTestId("native-docx-editor")
      ).toBeInTheDocument()

      fireEvent.click(await screen.findByText("Indent 2 chars"))
      await waitFor(() => {
        expect(callIndex("office_run_action")).toBeGreaterThan(-1)
      })
      expect(mockDocxSave).not.toHaveBeenCalled()
      expect(callIndex("office_save_document_base64")).toBe(-1)
    })
  })

  it("calls onFileMissing instead of rendering error page on not_found", async () => {
    mockCall.mockImplementation(async (cmd: string) => {
      if (cmd === "office_list_actions") return []
      if (cmd === "office_read_binary") {
        throw { code: "not_found", message: "File does not exist" }
      }
      return null
    })
    const onFileMissing = vi.fn()
    render(
      <OfficeDocumentViewer
        rootPath="/workspace"
        relPath="gone.docx"
        absolutePath="/workspace/gone.docx"
        title="gone.docx"
        visible
        active
        onFileMissing={onFileMissing}
      />
    )
    await waitFor(() => {
      expect(onFileMissing).toHaveBeenCalledTimes(1)
    })
    expect(screen.queryByText("File does not exist")).toBeNull()
  })
})
