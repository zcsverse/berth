"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { FileWarning, Loader2 } from "lucide-react"
import { toast } from "@/lib/notify"
import { isNotFoundError, toErrorMessage } from "@/lib/app-error"
import {
  officeEditDocument,
  officeInspectDocument,
  officeListActions,
  officeReadBinary,
  officeReadDocument,
  officeRunAction,
  officeSaveDocumentBase64,
  type OfficeActionInfo,
  type OfficeInspectResult,
  type OfficeReadItem,
} from "@/lib/api"
import { useWorkspaceStateStore } from "@/hooks/workspace/use-workspace-state-store"
import { useOptionalPointer } from "@/pointer/provider"
import { useDocumentContext } from "@/contexts/document-context"
import { ExternalConflictDialog } from "@/components/files/external-conflict-dialog"
import { useCtrlWheelZoom } from "@/components/files/file-viewer-runtime"
import { DocxViewer, type DocxViewerHandle } from "./docx-viewer"
import { PptxViewer, type PptxViewerHandle } from "./pptx-viewer"
import { XlsxViewer } from "./xlsx-viewer"
import { OfficeToolbar } from "./office-toolbar"
import {
  buildOfficeEditOps,
  decodeBase64ToUint8Array,
  encodeUint8ArrayToBase64,
  ensureOfficeEditorStylesheet,
  normalizeComparePath,
  officeFormatFromPath,
  parseCellInputValue,
  resolveOfficeErrorKind,
  type OfficeErrorKind,
  type PendingOfficeEdit,
} from "./office-utils"

const MAX_OFFICE_BASE64_BYTES = 50 * 1024 * 1024
const MIN_ZOOM = 50
const MAX_ZOOM = 200
const ZOOM_STEP = 15
const SELF_WRITE_GRACE_MS = 1200
const MAX_HISTORY_DEPTH = 50

export interface OfficeDocumentViewerProps {
  rootPath: string | null
  relPath: string | null
  absolutePath: string
  title: string
  visible: boolean
  active: boolean
  /** 文件从磁盘消失（not_found）时由外层统一收敛（干净 Tab 关闭、脏 Tab 标已删除）。 */
  onFileMissing?: () => void
  /** 将编辑态未保存标记同步给 Tab 元数据，防外部删除误关未保存文档。 */
  onDirtyChange?: (isDirty: boolean) => void
}

function cloneEditsMap(
  map: ReadonlyMap<string, PendingOfficeEdit>
): Map<string, PendingOfficeEdit> {
  const next = new Map<string, PendingOfficeEdit>()
  for (const [k, v] of map.entries()) {
    next.set(k, {
      ...v,
      format: v.format ? { ...v.format } : undefined,
    })
  }
  return next
}

/**
 * 内置 Office 文档工作台主容器：
 * - `.docx`：原生 OOXML Word 编辑器（`@docx-editor.dev/react` 懒加载）+ 原子二进制写盘；
 * - `.pptx`：原生 OOXML PowerPoint 编辑器（`@pptx-editor.dev/react` 懒加载）+ 原子二进制写盘；
 * - `.xlsx`：多工作表浏览与单元格编辑；
 * - 统一提供 `org.berth.office.actions` 插件动作与外部修改热刷新/冲突保护。
 */
export function OfficeDocumentViewer({
  rootPath,
  relPath,
  absolutePath,
  title,
  visible,
  active,
  onFileMissing,
  onDirtyChange,
}: OfficeDocumentViewerProps) {
  const onFileMissingRef = useRef(onFileMissing)
  useEffect(() => {
    onFileMissingRef.current = onFileMissing
  }, [onFileMissing])
  const onDirtyChangeRef = useRef(onDirtyChange)
  useEffect(() => {
    onDirtyChangeRef.current = onDirtyChange
  }, [onDirtyChange])
  const t = useTranslations("Office")
  const errorText = useCallback(
    (err: unknown) => {
      const kind = resolveOfficeErrorKind(err)
      return kind ? t(`errors.${kind}`) : toErrorMessage(err)
    },
    [t]
  )
  const pointer = useOptionalPointer()
  const { registerDocument } = useDocumentContext()

  const format = useMemo(
    () => officeFormatFromPath(relPath ?? absolutePath),
    [absolutePath, relPath]
  )

  const containerRef = useRef<HTMLDivElement | null>(null)
  const docxViewerRef = useRef<DocxViewerHandle | null>(null)
  const pptxViewerRef = useRef<PptxViewerHandle | null>(null)
  const [loading, setLoading] = useState(true)
  const [errorKind, setErrorKind] = useState<OfficeErrorKind | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)

  // 文档数据状态
  const [inspectResult, setInspectResult] =
    useState<OfficeInspectResult | null>(null)
  const [binaryBytes, setBinaryBytes] = useState<Uint8Array | null>(null)
  const [activeSheet, setActiveSheet] = useState<string | null>(null)
  const [sheetItems, setSheetItems] = useState<OfficeReadItem[]>([])
  const [zoom, setZoom] = useState(100)

  // 选中元素路径（用于 pointer 选区引用与插件动作 paths 参数）
  const [selectedPath, setSelectedPath] = useState<string | null>(null)

  // Word / PPT 原生编辑器脏状态
  const [docxDirty, setDocxDirty] = useState(false)
  const [pptxDirty, setPptxDirty] = useState(false)

  // Excel 本地单元格编辑与撤销/重做状态
  const [pendingEdits, setPendingEdits] = useState<
    Map<string, PendingOfficeEdit>
  >(() => new Map())
  const [undoStack, setUndoStack] = useState<
    Array<Map<string, PendingOfficeEdit>>
  >([])
  const [redoStack, setRedoStack] = useState<
    Array<Map<string, PendingOfficeEdit>>
  >([])
  const [saving, setSaving] = useState(false)
  const [conflictOpen, setConflictOpen] = useState(false)

  // 插件动作（org.berth.office.actions）
  const [actions, setActions] = useState<OfficeActionInfo[]>([])
  const [runningActionKey, setRunningActionKey] = useState<string | null>(null)

  const mtimeMsRef = useRef<number | null>(null)
  const forceSaveRef = useRef(false)
  const selfWriteAtRef = useRef(0)
  const isDirtyRef = useRef(false)

  const isDirty =
    format === "xlsx"
      ? pendingEdits.size > 0
      : format === "docx"
        ? docxDirty
        : format === "pptx"
          ? pptxDirty
          : false

  useEffect(() => {
    isDirtyRef.current = isDirty
    onDirtyChangeRef.current?.(isDirty)
  }, [isDirty])

  const sheetNames = useMemo(() => {
    if (!inspectResult || format !== "xlsx") return []
    return inspectResult.items
      .filter((item) => item.kind === "sheet")
      .map((item) => item.label ?? item.path.replace(/^\/sheet\[|\]$/g, ""))
  }, [format, inspectResult])

  // Ctrl/Cmd + 滚轮缩放（docx；pptx 由原生编辑器自身处理缩放）
  useCtrlWheelZoom(
    containerRef,
    (dir) => {
      setZoom((prev) =>
        dir === "in"
          ? Math.min(MAX_ZOOM, prev + ZOOM_STEP)
          : Math.max(MIN_ZOOM, prev - ZOOM_STEP)
      )
    },
    format === "docx" && visible
  )

  // 加载已启用的 org.berth.office.actions 插件动作
  useEffect(() => {
    const targetPath = relPath ?? absolutePath
    if (!targetPath) return
    let cancelled = false
    void officeListActions(targetPath)
      .then((list) => {
        if (!cancelled) setActions(list)
      })
      .catch(() => {
        if (!cancelled) setActions([])
      })
    return () => {
      cancelled = true
    }
  }, [absolutePath, relPath])

  // 加载文档主内容：
  // - `.docx` / `.pptx`：并行预加载编辑器 chunk + CSS 样式表，同时通过轻量 `office_read_binary`
  //   直读字节与 `mtimeMs`，跳过首屏同步 XML 解析；大纲摘要改为低优先级后台拉取；
  // - `.xlsx`：走 `office_inspect_document` 获取工作表列表与大纲。
  useEffect(() => {
    if (!rootPath || !relPath || !format) return
    let cancelled = false
    let cancelIdleOutline: (() => void) | null = null

    const scheduleBackgroundOutline = () => {
      const runOutline = () => {
        if (cancelled) return
        void officeInspectDocument(rootPath, relPath)
          .then((inspected) => {
            if (cancelled) return
            const outline = inspected.items
              .map((item) => item.text)
              .filter(Boolean)
              .join("\n")
            registerDocument({
              id: `file:${absolutePath}`,
              kind: "office",
              title,
              path: absolutePath,
              displayPath: relPath,
              content: outline,
            })
          })
          .catch(() => {
            // 后台摘要提取失败不影响正文编辑与展示
          })
      }

      if (
        typeof window !== "undefined" &&
        typeof window.requestIdleCallback === "function"
      ) {
        const handle = window.requestIdleCallback(runOutline, { timeout: 1500 })
        cancelIdleOutline = () => window.cancelIdleCallback(handle)
      } else {
        const timer = setTimeout(runOutline, 120)
        cancelIdleOutline = () => clearTimeout(timer)
      }
    }

    const load = async () => {
      const hasLoaded =
        format === "xlsx" ? inspectResult !== null : binaryBytes !== null
      setLoading((prev) => (hasLoaded ? prev : true))
      setErrorKind(null)
      setErrorMessage(null)

      try {
        if (format === "docx" || format === "pptx") {
          // 并行预热：立即注入样式表并预加载编辑器 chunk，与磁盘二进制读取并发执行
          ensureOfficeEditorStylesheet(format)
          if (format === "docx") {
            void import("./docx-editor-inner")
          } else {
            void import("./pptx-editor-inner")
          }

          const res = await officeReadBinary(
            rootPath,
            relPath,
            MAX_OFFICE_BASE64_BYTES
          )
          if (cancelled) return
          mtimeMsRef.current = res.mtimeMs ?? null
          setBinaryBytes(decodeBase64ToUint8Array(res.base64))
          // 首屏渲染不阻塞：摘要文本放到空闲时段后台提取并登记到 document-context
          scheduleBackgroundOutline()
        } else if (format === "xlsx") {
          const inspected = await officeInspectDocument(rootPath, relPath)
          if (cancelled) return
          mtimeMsRef.current = inspected.mtimeMs ?? null
          setInspectResult(inspected)

          const outline = inspected.items
            .map((item) => item.text)
            .filter(Boolean)
            .join("\n")
          registerDocument({
            id: `file:${absolutePath}`,
            kind: "office",
            title,
            path: absolutePath,
            displayPath: relPath,
            content: outline,
          })

          const sheets = inspected.items
            .filter((item) => item.kind === "sheet")
            .map(
              (item) => item.label ?? item.path.replace(/^\/sheet\[|\]$/g, "")
            )
          if (sheets.length > 0) {
            setActiveSheet((prev) =>
              prev && sheets.includes(prev) ? prev : sheets[0]
            )
          } else {
            setSheetItems([])
          }
        }
      } catch (err) {
        if (cancelled) return
        if (isNotFoundError(err) && onFileMissingRef.current) {
          onFileMissingRef.current()
          return
        }
        setErrorKind(resolveOfficeErrorKind(err))
        setErrorMessage(toErrorMessage(err))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    void load()
    return () => {
      cancelled = true
      cancelIdleOutline?.()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅在文件路径或 reloadTick 变更时重载
  }, [rootPath, relPath, format, reloadTick])

  // XLSX：按当前 activeSheet 读取单元格数据
  useEffect(() => {
    if (!rootPath || !relPath || format !== "xlsx" || !activeSheet) return
    let cancelled = false
    void officeReadDocument(rootPath, relPath, `/sheet[${activeSheet}]`)
      .then((res) => {
        if (!cancelled) setSheetItems(res.items)
      })
      .catch((err) => {
        if (!cancelled) {
          if (isNotFoundError(err) && onFileMissingRef.current) {
            onFileMissingRef.current()
            return
          }
          setErrorKind(resolveOfficeErrorKind(err))
          setErrorMessage(toErrorMessage(err))
        }
      })
    return () => {
      cancelled = true
    }
  }, [activeSheet, format, relPath, reloadTick, rootPath])

  // 文件变更热刷新监听与未保存冲突保护（只要变更路径：不扫树、不跑 git）
  const { subscribeEnvelopes } = useWorkspaceStateStore(rootPath, "paths")
  useEffect(() => {
    if (!rootPath || !relPath) return
    const target = normalizeComparePath(relPath)
    let timer: ReturnType<typeof setTimeout> | null = null
    const unsubscribe = subscribeEnvelopes(
      ({ changed_paths, removed_paths }) => {
        const matchesPath = (raw: string) => {
          const normalized = normalizeComparePath(raw)
          return normalized === target || target.startsWith(`${normalized}/`)
        }
        // 已确认为磁盘删除的条目交由外层 useOpenFileTabsWatch 统一收敛，避免无意义重载闪出错误页。
        if (removed_paths && removed_paths.some(matchesPath)) return
        if (!changed_paths || changed_paths.length === 0) return
        if (!changed_paths.some(matchesPath)) return
        if (Date.now() - selfWriteAtRef.current < SELF_WRITE_GRACE_MS) return

        if (isDirtyRef.current) {
          setConflictOpen(true)
          return
        }
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
          timer = null
          setReloadTick((tick) => tick + 1)
        }, 150)
      }
    )
    return () => {
      if (timer) clearTimeout(timer)
      unsubscribe()
    }
  }, [relPath, rootPath, subscribeEnvelopes])

  // 选中元素或文本 → 上报 pointer（unit: "office"）
  const handleSelectPath = useCallback(
    (path: string | null, excerpt: string) => {
      setSelectedPath(path)
      if (!path) {
        pointer?.reportSelection(null)
        return
      }

      const displayExcerpt = excerpt.trim() || path
      pointer?.reportSelection({
        excerpt: displayExcerpt,
        editable: false,
        source: {
          identity: { type: "file", path: absolutePath },
          span: { unit: "office", paths: [path] },
          excerpt: displayExcerpt,
        },
      })
    },
    [absolutePath, pointer]
  )

  // 保存 Word 原生编辑器内容（Ctrl/Cmd+S 或保存按钮）：导出完整 .docx 字节并原子写盘
  // 返回是否已写盘成功，供插件动作判断能否继续执行
  const handleSaveDocx = useCallback(async (): Promise<boolean> => {
    if (!rootPath || !relPath || format !== "docx" || saving) return false
    const handle = docxViewerRef.current
    if (!handle) return false

    setSaving(true)
    try {
      const buffer = await handle.save()
      if (!buffer) return false
      const base64 = encodeUint8ArrayToBase64(new Uint8Array(buffer))
      const res = await officeSaveDocumentBase64(
        rootPath,
        relPath,
        base64,
        forceSaveRef.current ? null : mtimeMsRef.current
      )
      mtimeMsRef.current = res.mtimeMs ?? mtimeMsRef.current
      selfWriteAtRef.current = Date.now()
      forceSaveRef.current = false
      setDocxDirty(false)
      return true
    } catch (err) {
      if (resolveOfficeErrorKind(err) === "conflict") {
        setConflictOpen(true)
      } else {
        toast.error(errorText(err))
      }
      return false
    } finally {
      setSaving(false)
    }
  }, [errorText, format, relPath, rootPath, saving])

  // 保存 PPT 原生编辑器内容（Ctrl/Cmd+S 或保存按钮）：导出完整 .pptx 字节并原子写盘
  const handleSavePptx = useCallback(async (): Promise<boolean> => {
    if (!rootPath || !relPath || format !== "pptx" || saving) return false
    const handle = pptxViewerRef.current
    if (!handle) return false

    setSaving(true)
    try {
      const savedBytes = handle.save()
      if (!savedBytes) return false
      const base64 = encodeUint8ArrayToBase64(savedBytes)
      const res = await officeSaveDocumentBase64(
        rootPath,
        relPath,
        base64,
        forceSaveRef.current ? null : mtimeMsRef.current
      )
      mtimeMsRef.current = res.mtimeMs ?? mtimeMsRef.current
      selfWriteAtRef.current = Date.now()
      forceSaveRef.current = false
      handle.markSaved()
      setPptxDirty(false)
      return true
    } catch (err) {
      if (resolveOfficeErrorKind(err) === "conflict") {
        setConflictOpen(true)
      } else {
        toast.error(errorText(err))
      }
      return false
    } finally {
      setSaving(false)
    }
  }, [errorText, format, relPath, rootPath, saving])

  // Excel 本地编辑与 Undo / Redo
  const commitPendingMutation = useCallback(
    (mutator: (draft: Map<string, PendingOfficeEdit>) => void) => {
      setPendingEdits((prev) => {
        const snapshot = cloneEditsMap(prev)
        const next = cloneEditsMap(prev)
        mutator(next)
        setUndoStack((stack) => [...stack, snapshot].slice(-MAX_HISTORY_DEPTH))
        setRedoStack([])
        return next
      })
    },
    []
  )

  const handleEditCell = useCallback(
    (path: string, rawValue: string) => {
      commitPendingMutation((draft) => {
        draft.set(path, {
          path,
          text: rawValue,
          cellValue: parseCellInputValue(rawValue),
        })
      })
    },
    [commitPendingMutation]
  )

  const handleUndo = useCallback(() => {
    if (format !== "xlsx") return
    setUndoStack((stack) => {
      if (stack.length === 0) return stack
      const previous = stack[stack.length - 1]
      setRedoStack((redo) => [...redo, cloneEditsMap(pendingEdits)])
      setPendingEdits(previous)
      return stack.slice(0, -1)
    })
  }, [format, pendingEdits])

  const handleRedo = useCallback(() => {
    if (format !== "xlsx") return
    setRedoStack((stack) => {
      if (stack.length === 0) return stack
      const next = stack[stack.length - 1]
      setUndoStack((undo) => [...undo, cloneEditsMap(pendingEdits)])
      setPendingEdits(next)
      return stack.slice(0, -1)
    })
  }, [format, pendingEdits])

  // 保存 Excel 单元格编辑（Ctrl/Cmd+S）
  const handleSaveXlsx = useCallback(async (): Promise<boolean> => {
    if (
      !rootPath ||
      !relPath ||
      format !== "xlsx" ||
      pendingEdits.size === 0 ||
      saving
    ) {
      return false
    }
    const ops = buildOfficeEditOps(format, pendingEdits)
    if (ops.length === 0) return false

    setSaving(true)
    try {
      const res = await officeEditDocument(
        rootPath,
        relPath,
        ops,
        forceSaveRef.current ? null : mtimeMsRef.current
      )
      mtimeMsRef.current = res.mtimeMs ?? mtimeMsRef.current
      selfWriteAtRef.current = Date.now()
      forceSaveRef.current = false
      setPendingEdits(new Map())
      setUndoStack([])
      setRedoStack([])
      setReloadTick((tick) => tick + 1)
      return true
    } catch (err) {
      if (resolveOfficeErrorKind(err) === "conflict") {
        setConflictOpen(true)
      } else {
        toast.error(errorText(err))
      }
      return false
    } finally {
      setSaving(false)
    }
  }, [errorText, format, pendingEdits, relPath, rootPath, saving])

  // 手动刷新（有未保存修改时弹冲突确认）
  const handleRefresh = useCallback(() => {
    if (isDirtyRef.current) {
      setConflictOpen(true)
      return
    }
    setReloadTick((tick) => tick + 1)
  }, [])

  const handleConflictKeepLocal = useCallback(() => {
    setConflictOpen(false)
    forceSaveRef.current = true
  }, [])

  const handleConflictReload = useCallback(() => {
    setConflictOpen(false)
    forceSaveRef.current = false
    setDocxDirty(false)
    setPptxDirty(false)
    setPendingEdits(new Map())
    setUndoStack([])
    setRedoStack([])
    setReloadTick((tick) => tick + 1)
  }, [])

  // 执行插件注册的 Office 动作
  const handleRunAction = useCallback(
    async (action: OfficeActionInfo) => {
      if (!rootPath || !relPath || runningActionKey !== null) return
      const key = `${action.toolId}:${action.id}`
      setRunningActionKey(key)
      try {
        // 有未保存修改时先走现有保存；保存失败或进入冲突则中止动作，保留本地修改
        if (isDirtyRef.current) {
          const saved =
            format === "docx"
              ? await handleSaveDocx()
              : format === "pptx"
                ? await handleSavePptx()
                : format === "xlsx"
                  ? await handleSaveXlsx()
                  : false
          if (!saved) return
        }
        const res = await officeRunAction(
          rootPath,
          relPath,
          action.toolId,
          action.id,
          selectedPath ? [selectedPath] : []
        )
        mtimeMsRef.current = res.mtimeMs ?? mtimeMsRef.current
        selfWriteAtRef.current = Date.now()
        setDocxDirty(false)
        setPptxDirty(false)
        setPendingEdits(new Map())
        setUndoStack([])
        setRedoStack([])
        setReloadTick((tick) => tick + 1)
      } catch (err) {
        toast.error(errorText(err))
      } finally {
        setRunningActionKey(null)
      }
    },
    [
      errorText,
      format,
      handleSaveDocx,
      handleSavePptx,
      handleSaveXlsx,
      relPath,
      rootPath,
      runningActionKey,
      selectedPath,
    ]
  )

  // 全局快捷键：Ctrl/Cmd+S 保存（DOCX/PPTX/XLSX），Ctrl/Cmd+Z 撤销重做（仅 XLSX）
  useEffect(() => {
    if (!visible || !active) return
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        if (format === "docx") {
          event.preventDefault()
          void handleSaveDocx()
        } else if (format === "pptx") {
          event.preventDefault()
          void handleSavePptx()
        } else if (format === "xlsx") {
          event.preventDefault()
          void handleSaveXlsx()
        }
        return
      }
      if (
        format === "xlsx" &&
        (event.metaKey || event.ctrlKey) &&
        event.key.toLowerCase() === "z"
      ) {
        const target = event.target as HTMLElement | null
        const inInput =
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable)
        if (inInput) return
        event.preventDefault()
        if (event.shiftKey) {
          handleRedo()
        } else {
          handleUndo()
        }
      }
    }
    window.addEventListener("keydown", onKeyDown)
    return () => window.removeEventListener("keydown", onKeyDown)
  }, [
    active,
    format,
    handleRedo,
    handleSaveDocx,
    handleSavePptx,
    handleSaveXlsx,
    handleUndo,
    visible,
  ])

  const localizedError = useMemo(() => {
    if (!errorKind) return errorMessage
    return t(`errors.${errorKind}`)
  }, [errorKind, errorMessage, t])

  if (!format || !rootPath || !relPath) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
        <FileWarning className="h-8 w-8 text-muted-foreground" />
        <div className="text-sm font-medium text-foreground">
          {t("errors.corrupted")}
        </div>
      </div>
    )
  }

  return (
    <>
      <OfficeToolbar
        format={format}
        zoom={zoom}
        minZoom={MIN_ZOOM}
        maxZoom={MAX_ZOOM}
        onZoomIn={() => setZoom((z) => Math.min(MAX_ZOOM, z + ZOOM_STEP))}
        onZoomOut={() => setZoom((z) => Math.max(MIN_ZOOM, z - ZOOM_STEP))}
        onZoomReset={() => setZoom(100)}
        sheets={sheetNames}
        activeSheet={activeSheet}
        onSelectSheet={(name) => {
          setSelectedPath(null)
          setActiveSheet(name)
        }}
        canUndo={format === "xlsx" && undoStack.length > 0}
        canRedo={format === "xlsx" && redoStack.length > 0}
        onUndo={handleUndo}
        onRedo={handleRedo}
        isDirty={isDirty}
        saving={saving}
        onSave={() => {
          if (format === "docx") {
            void handleSaveDocx()
          } else if (format === "pptx") {
            void handleSavePptx()
          } else if (format === "xlsx") {
            void handleSaveXlsx()
          }
        }}
        onRefresh={handleRefresh}
        actions={actions}
        runningActionKey={runningActionKey}
        onRunAction={(action) => void handleRunAction(action)}
      />

      <ExternalConflictDialog
        open={conflictOpen}
        path={title || relPath}
        onKeepLocal={handleConflictKeepLocal}
        onReload={handleConflictReload}
      />

      <div
        ref={containerRef}
        className="relative flex h-full min-h-0 w-full flex-col"
      >
        <div className="relative min-h-0 flex-1">
          {loading && (format === "xlsx" ? !inspectResult : !binaryBytes) ? (
            <div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" />
            </div>
          ) : errorKind || errorMessage ? (
            <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
              <FileWarning className="h-8 w-8 text-muted-foreground" />
              <div className="max-w-md text-sm font-medium text-foreground">
                {localizedError}
              </div>
              {errorKind && errorMessage && errorMessage !== localizedError && (
                <div className="max-w-md break-words text-xs text-muted-foreground">
                  {errorMessage}
                </div>
              )}
            </div>
          ) : format === "docx" ? (
            <DocxViewer
              ref={docxViewerRef}
              bytes={binaryBytes}
              renderKey={reloadTick}
              title={title || relPath}
              zoom={zoom}
              onDirtyChange={setDocxDirty}
              onRequestSave={() => void handleSaveDocx()}
              onSelectionChange={(selection) => {
                handleSelectPath(
                  selection?.path ?? null,
                  selection?.excerpt ?? ""
                )
              }}
            />
          ) : format === "pptx" ? (
            <PptxViewer
              ref={pptxViewerRef}
              bytes={binaryBytes}
              renderKey={reloadTick}
              onDirtyChange={setPptxDirty}
              onSelectionChange={(selection) => {
                handleSelectPath(
                  selection?.path ?? null,
                  selection?.excerpt ?? ""
                )
              }}
            />
          ) : activeSheet ? (
            <XlsxViewer
              sheetName={activeSheet}
              items={sheetItems}
              selectedPath={selectedPath}
              pendingEdits={pendingEdits}
              onSelectPath={(path, excerpt) => handleSelectPath(path, excerpt)}
              onEditCell={handleEditCell}
            />
          ) : null}
        </div>
      </div>
    </>
  )
}
