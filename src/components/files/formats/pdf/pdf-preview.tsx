"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { MouseEvent as ReactMouseEvent } from "react"
import type { PDFDocumentProxy } from "pdfjs-dist"
import { useTranslations } from "next-intl"
import {
  ChevronLeft,
  ChevronRight,
  Eraser,
  Highlighter,
  PenLine,
  Redo2,
  Undo2,
} from "lucide-react"
import { isNotFoundError } from "@/lib/app-error"
import { toast } from "@/lib/notify"
import { cn } from "@/lib/utils"
import type { WorkspaceFileRef } from "@/lib/files/file-workspace-tab"
import { saveBinaryFile } from "@/lib/api"
import { workspaceFileRuntime } from "@/lib/workspace/workspace-file-runtime"
import { openPdfDocument } from "@/lib/pdf/open-pdf-document"
import { readPdfSourceVersion } from "@/lib/pdf/pdf-source"
import {
  acquirePdfSession,
  retirePdfSessions,
  pdfSessionKey,
  type PdfSessionAcquire,
} from "@/lib/pdf/pdf-session-cache"
import {
  loadPdfReadingPosition,
  savePdfReadingPosition,
  type PdfReadingPosition,
} from "@/lib/pdf/pdf-reading-position"
import { openUrl } from "@/lib/platform"
import { useSplitLayoutTransaction } from "@/lib/workspace/split-layout-transaction-context"
import {
  FILE_TOOLBAR_BUTTON,
  FileTabButton,
  FileViewerToolbar,
  useCtrlWheelZoom,
  ZoomControls,
} from "@/components/files/file-viewer-runtime"
import {
  createHighlight,
  loadHighlights,
  saveHighlights,
  type PdfHighlight,
} from "@/lib/pdf/pdf-highlight-store"
import {
  capturePdfSelectionGeometry,
  type PdfSelectionGeometry,
} from "@/lib/pdf/pdf-selection-geometry"
import {
  clearSettledSelection,
  paintSettledSelection,
  snapSelectionToWords,
} from "@/lib/pdf/pdf-selection-settle"
import { useOptionalPointer, type PointerSelectionAction } from "@/pointer"
import type { MenuAnchor } from "@/pointer/position"
import { installSafeGetComputedStyle } from "@/lib/safe-get-computed-style"
import { installInkOwnership } from "@/lib/pdf/pdf-ink"
import { PdfHighlightLayer } from "./pdf-highlight-layer"
import { usePdfInk } from "./use-pdf-ink"
import { PdfHighlightPalette, PdfCommentEditor } from "./pdf-comment-editor"

import "pdfjs-dist/web/pdf_viewer.css"
import "./pdf-text-layer.css"

export interface PdfPreviewProps {
  file: WorkspaceFileRef
  sourceRevision: number
  /** Optional bounded text provider for the current-document context bridge. */
  onTextContent?: (content: string) => void
  /** 文件从磁盘消失（not_found）时由外层统一收敛关闭该 Tab，不停留在错误页。 */
  onFileMissing?: () => void
  initialPage?: number | null
}

type SelectionEnds = [Node | null, number, Node | null, number]

function selectionEnds(selection: Selection): SelectionEnds {
  return [
    selection.anchorNode,
    selection.anchorOffset,
    selection.focusNode,
    selection.focusOffset,
  ]
}

const MAX_PDF_CONTEXT_CHARS = 256 * 1024
const MIN_SCALE = 0.1
const MAX_SCALE = 3
const SCALE_STEP = 1.2

/** 从 PDF 文字层拖选期间挂在 html 上（pdf-text-layer.css）。 */
const DRAG_SELECT_CLASS = "berth-pdf-drag-selecting"

type PdfViewerModule = typeof import("pdfjs-dist/legacy/web/pdf_viewer.mjs")
type PdfViewerInstance = InstanceType<PdfViewerModule["PDFViewer"]>
type PdfjsModule = typeof import("pdfjs-dist")

/** 手写笔颜色与粗细（粗细单位是 PDF 点，写进文件的 Ink 线宽）。 */
const INK_COLORS = [
  { value: "#111827", label: "pdfInkBlack" },
  { value: "#dc2626", label: "pdfInkRed" },
  { value: "#2563eb", label: "pdfInkBlue" },
] as const
const INK_THICKNESS = [
  { value: 1.2, label: "pdfInkThin" },
  { value: 2.4, label: "pdfInkThick" },
] as const

export function PdfPreview({
  file,
  sourceRevision,
  onTextContent,
  onFileMissing,
  initialPage,
}: PdfPreviewProps) {
  const t = useTranslations("Folder.fileWorkspacePanel")
  const translateRef = useRef(t)
  useEffect(() => {
    translateRef.current = t
  }, [t])
  const onFileMissingRef = useRef(onFileMissing)
  useEffect(() => {
    onFileMissingRef.current = onFileMissing
  }, [onFileMissing])
  const { rootPath, path } = file
  const layoutTransaction = useSplitLayoutTransaction()
  const containerRef = useRef<HTMLDivElement>(null)
  const viewerElementRef = useRef<HTMLDivElement>(null)
  const viewerRef = useRef<PdfViewerInstance | null>(null)
  const fitWidthRef = useRef(true)
  const [viewerModule, setViewerModule] = useState<PdfViewerModule | null>(null)
  const pdfjsRef = useRef<PdfjsModule | null>(null)
  // 手写：Berth 自己的笔迹层（use-pdf-ink），退出手写时写成 Ink 批注整份写回 PDF（增量更新，不改原内容）。
  const [inkAvailable, setInkAvailable] = useState(false)
  const [inkSaving, setInkSaving] = useState(false)
  const inkSavingRef = useRef(false)
  const inkResaveQueuedRef = useRef(false)
  const lastSelfInkWriteAtRef = useRef(0)
  const [appliedRevision, setAppliedRevision] = useState(sourceRevision)
  const ignoredRevisionRef = useRef<number | null>(null)
  const openedVersionRef = useRef<string | null>(null)
  const sessionAcquireRef = useRef<PdfSessionAcquire | null>(null)
  const [pdfDoc, setPdfDoc] = useState<PDFDocumentProxy | null>(null)
  const ink = usePdfInk(pdfDoc)
  const { attach: attachInk, setInking } = ink
  const [loadedSessionKey, setLoadedSessionKey] = useState<string | null>(null)
  const [total, setTotal] = useState(0)
  const [activePage, setActivePage] = useState(1)
  const [scale, setScale] = useState(1)
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading")
  const [error, setError] = useState<string | null>(null)
  const [highlights, setHighlights] = useState<PdfHighlight[]>([])
  const [editingHighlightId, setEditingHighlightId] = useState<string | null>(
    null
  )
  const [editingAnchor, setEditingAnchor] = useState<MenuAnchor | null>(null)
  const [viewerElement, setViewerElement] = useState<HTMLElement | null>(null)
  const lastSelectionRef = useRef<PdfSelectionGeometry | null>(null)
  /** 松手整理后的选区端点；选区再变（新拖选、键盘扩选、折叠）就撤掉补缝色块。 */
  const settledEndsRef = useRef<SelectionEnds | null>(null)
  const hydratedRef = useRef(false)
  const dirtyRef = useRef(false)

  // 手写中或刚自动写回的窗口内，忽略文件监听带来的 sourceRevision 抖动；
  // 记录已忽略的 revision，避免退出手写瞬间又补触发一次无意义重载。
  useEffect(() => {
    if (sourceRevision === appliedRevision) return
    if (ignoredRevisionRef.current === sourceRevision) return
    if (
      ink.inking ||
      inkSavingRef.current ||
      Date.now() - lastSelfInkWriteAtRef.current < 5000
    ) {
      ignoredRevisionRef.current = sourceRevision
      return
    }
    // 正在打开的先开完再比对，不从头重来。
    if (status === "loading") return
    let cancelled = false
    const reload = () => {
      if (cancelled) return
      ignoredRevisionRef.current = null
      setAppliedRevision(sourceRevision)
    }
    const opened = openedVersionRef.current
    if (opened === null) {
      reload()
      return
    }
    // 监听数不清变化时只会说「可能都变了」（如把家目录当项目），每次都会走到这里；文件没变就不重开。
    readPdfSourceVersion({ rootPath, path }).then(
      (current) => {
        if (cancelled) return
        if (current === opened) ignoredRevisionRef.current = sourceRevision
        else reload()
      },
      (caught) => {
        if (cancelled) return
        if (isNotFoundError(caught) && onFileMissingRef.current) {
          onFileMissingRef.current()
          return
        }
        reload()
      }
    )
    return () => {
      cancelled = true
    }
  }, [appliedRevision, ink.inking, path, rootPath, sourceRevision, status])

  const sessionKey = useMemo(
    () => pdfSessionKey({ rootPath, path }, appliedRevision),
    [appliedRevision, path, rootPath]
  )

  useEffect(() => {
    installSafeGetComputedStyle()
    let cancelled = false
    // legacy 构建自带 polyfill（如 Map.getOrInsertComputed），Electron 内置 Chromium 缺这些新 API
    void import("pdfjs-dist/legacy/build/pdf.mjs")
      .then((pdfjsLib) => {
        ;(
          globalThis as typeof globalThis & {
            pdfjsLib?: typeof pdfjsLib
          }
        ).pdfjsLib = pdfjsLib
        pdfjsRef.current = pdfjsLib
        return import("pdfjs-dist/legacy/web/pdf_viewer.mjs")
      })
      .then((module) => {
        if (!cancelled) setViewerModule(module)
      })
      .catch((caught) => {
        if (cancelled) return
        setError(caught instanceof Error ? caught.message : String(caught))
        setStatus("error")
      })
    return () => {
      cancelled = true
    }
  }, [])

  const openSession = useCallback(
    (signal: AbortSignal) =>
      openPdfDocument({
        file: { rootPath, path },
        revision: appliedRevision,
        signal,
        requestPassword: async () =>
          window.prompt(translateRef.current("pdfPassword")) ?? null,
      }),
    [appliedRevision, path, rootPath]
  )

  useEffect(() => {
    let cancelled = false
    openedVersionRef.current = null
    setStatus("loading")
    setError(null)
    setPdfDoc(null)
    setLoadedSessionKey(null)
    setTotal(0)
    setActivePage(1)
    fitWidthRef.current = true

    const acquisition = acquirePdfSession(sessionKey, openSession)
    sessionAcquireRef.current = acquisition

    void (async () => {
      try {
        const lease = await acquisition.promise
        if (cancelled) {
          lease.release()
          return
        }
        if (sessionAcquireRef.current !== acquisition) {
          lease.release()
          return
        }
        const opened = lease.session
        if (!opened.document.numPages || opened.document.numPages < 1) {
          lease.release()
          throw new Error("PDF has no pages")
        }
        openedVersionRef.current = opened.sourceVersion
        setTotal(opened.document.numPages)
        setLoadedSessionKey(sessionKey)
        setPdfDoc(opened.document)
        setStatus("ready")
      } catch (caught) {
        if (!cancelled) {
          if (isNotFoundError(caught) && onFileMissingRef.current) {
            onFileMissingRef.current()
            return
          }
          setError(
            caught instanceof Error
              ? caught.message
              : typeof caught === "string"
                ? caught
                : translateRef.current("pdfLoadFailed")
          )
          setStatus("error")
        }
      }
    })()

    return () => {
      cancelled = true
      const current = sessionAcquireRef.current
      sessionAcquireRef.current = null
      setPdfDoc(null)
      current?.release()
    }
  }, [openSession, sessionKey])

  useEffect(() => {
    const container = containerRef.current
    const viewerElement = viewerElementRef.current
    if (
      !pdfDoc ||
      loadedSessionKey !== sessionKey ||
      !viewerModule ||
      !container ||
      !viewerElement
    )
      return

    const eventBus = new viewerModule.EventBus()
    const linkService = new viewerModule.PDFLinkService({ eventBus })
    const viewerAbortController = new AbortController()
    const viewerSession = acquirePdfSession(sessionKey, openSession)
    const viewerOptions = {
      container,
      viewer: viewerElement,
      eventBus,
      linkService,
      textLayerMode: 1,
      removePageBorders: true,
      abortSignal: viewerAbortController.signal,
    }
    const viewer = new viewerModule.PDFViewer(viewerOptions)
    viewerRef.current = viewer
    linkService.setViewer(viewer)

    const positionFile = { rootPath, path }
    // 显式跳转（引用 / 搜索结果）优先于上次阅读位置。
    const saved =
      initialPage == null ? loadPdfReadingPosition(positionFile) : null
    // 恢复完成前 pdf.js 会报告第 1 页的位置，不能拿它覆盖已存的位置。
    let restored = false
    let saveTimer: ReturnType<typeof setTimeout> | null = null
    let pendingPosition: PdfReadingPosition | null = null
    const flushPosition = () => {
      if (saveTimer !== null) clearTimeout(saveTimer)
      saveTimer = null
      if (pendingPosition) savePdfReadingPosition(positionFile, pendingPosition)
      pendingPosition = null
    }
    const initPages = () => {
      const restore = () => {
        if (saved && !saved.fitWidth) {
          fitWidthRef.current = false
          viewer.currentScale = Math.min(
            MAX_SCALE,
            Math.max(MIN_SCALE, saved.scale)
          )
        } else {
          viewer.currentScaleValue = "page-width"
        }
        if (saved) {
          viewer.scrollPageIntoView({
            pageNumber: Math.min(viewer.pagesCount, saved.page),
            destArray: [null, { name: "XYZ" }, saved.left, saved.top, null],
          })
        }
        restored = true
      }
      if (layoutTransaction) layoutTransaction.schedule(restore)
      else restore()
      if (saved) return
      const requested = initialPage ?? 1
      viewer.currentPageNumber = Math.min(
        viewer.pagesCount,
        Math.max(1, requested)
      )
    }
    // 文件 tab 常驻但隐藏（display:none）时 pdf.js 量不到尺寸、滚动会抛错：等容器可见再初始化
    let initPending = false
    const hidden = () => container.checkVisibility?.() === false
    const handlePagesInit = () => {
      // 文档权限禁止修改时 pdf.js 不装编辑器（模式为 DISABLE），不给手写入口
      const lib = pdfjsRef.current
      setInkAvailable(
        !!lib &&
          (viewer.annotationEditorMode as unknown as number) !==
            lib.AnnotationEditorType.DISABLE
      )
      if (hidden()) initPending = true
      else initPages()
    }
    const handleViewArea = (event: {
      location?: { pageNumber: number; top: number; left: number }
    }) => {
      const location = event.location
      if (!restored || !location) return
      pendingPosition = {
        page: location.pageNumber,
        top: location.top,
        left: location.left,
        fitWidth: fitWidthRef.current,
        scale: viewer.currentScale,
      }
      if (saveTimer === null) saveTimer = setTimeout(flushPosition, 500)
    }
    const handlePageChanging = (event: { pageNumber: number }) => {
      setActivePage(event.pageNumber)
    }
    const handleScaleChanging = (event: { scale: number }) => {
      setScale(event.scale)
    }

    eventBus.on("pagesinit", handlePagesInit)
    eventBus.on("pagechanging", handlePageChanging)
    eventBus.on("scalechanging", handleScaleChanging)
    eventBus.on("updateviewarea", handleViewArea)
    // 先接管文件里的 Ink 批注再交给 viewer：页面第一次画底图就跳过它们
    installInkOwnership(pdfDoc)
    const detachInk = attachInk(
      viewer as unknown as Parameters<typeof attachInk>[0],
      eventBus as unknown as Parameters<typeof attachInk>[1],
      container
    )
    viewer.setDocument(pdfDoc)
    linkService.setDocument(pdfDoc)

    const applyFitWidthIfNeeded = () => {
      viewerElement.style.transform = ""
      if (!fitWidthRef.current || container.clientWidth <= 0) return
      const page = viewer.getPageView?.(viewer.currentPageNumber - 1)
      const currentScale = viewer.currentScale
      // drawingDelay:0 → 先 cssTransform 已有 canvas，下一 macrotask 再栅格化，
      // 避免松手瞬间把页面清空。
      if (
        page &&
        page.width > 0 &&
        currentScale > 0 &&
        typeof viewer.updateScale === "function"
      ) {
        const pageWidthScale = (container.clientWidth / page.width) * page.scale
        const scaleFactor = pageWidthScale / currentScale
        if (Number.isFinite(scaleFactor) && scaleFactor > 0) {
          viewer.updateScale({
            scaleFactor,
            drawingDelay: 0,
          })
          return
        }
      }
      viewer.currentScaleValue = "page-width"
    }
    const scheduleFitWidth = () => {
      if (initPending) {
        if (hidden()) return
        initPending = false
        initPages()
        return
      }
      if (layoutTransaction?.isPreviewing()) previewFitWidth()
      if (layoutTransaction) layoutTransaction.schedule(applyFitWidthIfNeeded)
      else applyFitWidthIfNeeded()
    }
    // 拖分隔线时只用 CSS 缩放跟住宽度（不重画页面），松手再按新宽度重新栅格化；
    // 不跟的话页面保持旧宽度，右侧被裁掉，像被旁边的面板盖住
    const previewFitWidth = () => {
      const page = viewer.getPageView?.(viewer.currentPageNumber - 1)
      if (!fitWidthRef.current || !page || page.width <= 0) return
      viewerElement.style.transformOrigin = "0 0"
      viewerElement.style.transform = `scale(${container.clientWidth / page.width})`
    }
    const resizeObserver = new ResizeObserver(scheduleFitWidth)
    resizeObserver.observe(container)

    return () => {
      viewerRef.current = null
      setInkAvailable(false)
      setInking(false)
      detachInk()
      resizeObserver.disconnect()
      viewerElement.style.transform = ""
      eventBus.off("pagesinit", handlePagesInit)
      eventBus.off("pagechanging", handlePageChanging)
      eventBus.off("scalechanging", handleScaleChanging)
      eventBus.off("updateviewarea", handleViewArea)
      flushPosition()
      viewer.forceRendering = () => false
      if (viewer.renderingQueue) {
        viewer.renderingQueue.renderView = () => false
      }
      viewer.setDocument(null as unknown as PDFDocumentProxy)
      linkService.setDocument(null)
      viewerAbortController.abort()
      viewerSession.release()
    }
  }, [
    attachInk,
    initialPage,
    layoutTransaction,
    loadedSessionKey,
    openSession,
    path,
    pdfDoc,
    rootPath,
    sessionKey,
    setInking,
    viewerModule,
  ])

  useEffect(() => {
    if (
      !pdfDoc ||
      loadedSessionKey !== sessionKey ||
      total < 1 ||
      !onTextContent
    )
      return
    let cancelled = false
    let extractionStarted = false
    const acquisition = acquirePdfSession(sessionKey, openSession)
    const extractionTimer = window.setTimeout(() => {
      extractionStarted = true
      void (async () => {
        const pages: string[] = []
        let length = 0
        try {
          const lease = await acquisition.promise
          if (cancelled) return
          const document = lease.session.document
          for (let pageNumber = 1; pageNumber <= total; pageNumber += 1) {
            if (cancelled) break
            const page = await document.getPage(pageNumber)
            if (cancelled) break
            const textContent = await page.getTextContent()
            if (cancelled) break
            const text = textContent.items
              .map((item) => ("str" in item ? item.str : ""))
              .join(" ")
              .trim()
            if (text) {
              const pageText = `\n\n[Page ${pageNumber}]\n${text}`
              const remaining = MAX_PDF_CONTEXT_CHARS - length
              if (remaining <= 0) break
              pages.push(pageText.slice(0, remaining))
              length += Math.min(pageText.length, remaining)
            }
            if (cancelled || length >= MAX_PDF_CONTEXT_CHARS) break
            if (pageNumber % 4 === 0) {
              await new Promise<void>((resolve) =>
                window.setTimeout(resolve, 0)
              )
            }
          }
        } catch (error) {
          if (cancelled) return
          console.error("[PdfPreview] failed to extract text", error)
        } finally {
          acquisition.release()
        }
        if (!cancelled) onTextContent(pages.join(""))
      })()
    }, 250)
    return () => {
      cancelled = true
      window.clearTimeout(extractionTimer)
      if (!extractionStarted) acquisition.release()
    }
  }, [loadedSessionKey, onTextContent, openSession, pdfDoc, sessionKey, total])

  // pdf.js 把外链渲染成普通 <a href>，默认会让整个 webview 跳过去；
  // 改由系统浏览器打开。文内跳转（#dest）仍交给 pdf.js。
  const handleExternalLinkClick = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      const link = (event.target as Element).closest<HTMLAnchorElement>(
        ".annotationLayer a[href]"
      )
      if (!link || !/^(https?|mailto):/i.test(link.href)) return
      event.preventDefault()
      event.stopPropagation()
      void openUrl(link.href)
    },
    []
  )

  // 选区几何：松手时记一份，供焦点移到批注输入框（选区已丢）后仍能高亮。
  // 拖选由浏览器原生完成；松手可能在本组件之外，所以挂在 document 上。
  // 只整理这一次按压里新起的选区：轻点旁边想取消时选区还在（浏览器在松手后才清），
  // 这时再吸附 / 重画会把它重新设回去，iOS 上就怎么点都取消不掉。
  const pressEndsRef = useRef<SelectionEnds | null>(null)
  const handleSelectionPointerDown = useCallback((event: PointerEvent) => {
    const selection = window.getSelection()
    pressEndsRef.current = selection ? selectionEnds(selection) : null
    // 鼠标从文字层起拖：页面以外的文字暂不可选，指针拖出页面时选区停在原处，
    // 不会跳回页首（pdf.js 的 endOfContent 只管得到页面之内）。
    if (
      event.pointerType !== "touch" &&
      event.target instanceof Element &&
      event.target.closest(".textLayer") &&
      viewerElementRef.current?.contains(event.target)
    )
      document.documentElement.classList.add(DRAG_SELECT_CLASS)
  }, [])
  const handleSelectionPointerUp = useCallback(() => {
    const viewerElement = viewerElementRef.current
    const container = containerRef.current
    const selection = window.getSelection()
    const before = pressEndsRef.current
    pressEndsRef.current = null
    if (!viewerElement || !container || !selection) return
    if (
      before &&
      selectionEnds(selection).every((end, index) => end === before[index])
    )
      return
    if (viewerElement.contains(selection.anchorNode))
      snapSelectionToWords(selection)
    const geom = capturePdfSelectionGeometry(viewerElement)
    if (geom && geom.pages.size > 0) {
      lastSelectionRef.current = geom
      paintSettledSelection(container, geom)
      settledEndsRef.current = selectionEnds(selection)
    }
  }, [])

  useEffect(() => {
    const onSelectionChange = () => {
      const container = containerRef.current
      const selection = window.getSelection()
      const settled = settledEndsRef.current
      if (!container || !settled) return
      if (
        selection &&
        selectionEnds(selection).every((end, index) => end === settled[index])
      )
        return
      settledEndsRef.current = null
      clearSettledSelection(container)
    }
    document.addEventListener("selectionchange", onSelectionChange)
    document.addEventListener("pointerdown", handleSelectionPointerDown)
    document.addEventListener("pointerup", handleSelectionPointerUp)
    const endDragSelect = () =>
      document.documentElement.classList.remove(DRAG_SELECT_CLASS)
    document.addEventListener("pointerup", endDragSelect)
    document.addEventListener("pointercancel", endDragSelect)
    window.addEventListener("blur", endDragSelect)
    return () => {
      endDragSelect()
      document.removeEventListener("pointerup", endDragSelect)
      document.removeEventListener("pointercancel", endDragSelect)
      window.removeEventListener("blur", endDragSelect)
      document.removeEventListener("selectionchange", onSelectionChange)
      document.removeEventListener("pointerdown", handleSelectionPointerDown)
      document.removeEventListener("pointerup", handleSelectionPointerUp)
    }
  }, [handleSelectionPointerDown, handleSelectionPointerUp])

  const captureCurrentSelection = useCallback(() => {
    // 当前选区仍在页面里时以它为准（含键盘扩选），否则用松手时记下的那份。
    const viewerElement = viewerElementRef.current
    const live = viewerElement
      ? capturePdfSelectionGeometry(viewerElement)
      : null
    if (live && live.pages.size > 0) {
      lastSelectionRef.current = live
      return live
    }
    return lastSelectionRef.current
  }, [])

  // PDF 就绪后加载 sidecar 高亮。
  // 依赖用原始字段 rootPath/path 而非 file 对象：父组件传 inline 对象字面量，
  // 每次渲染都是新引用（pointer 菜单开关就会触发），若依赖 file 会导致
  // hydrate 在用户创建高亮后重跑，把 setHighlights 覆盖回空 sidecar。
  useEffect(() => {
    if (!pdfDoc || loadedSessionKey !== sessionKey) return
    let cancelled = false
    hydratedRef.current = false
    void loadHighlights({ rootPath, path }).then((loaded) => {
      if (cancelled) return
      setHighlights(loaded)
      hydratedRef.current = true
    })
    return () => {
      cancelled = true
    }
  }, [loadedSessionKey, path, pdfDoc, rootPath, sessionKey])

  // 高亮变化时保存（仅用户操作后，避免初始加载回写）
  useEffect(() => {
    if (!hydratedRef.current || !dirtyRef.current) return
    void saveHighlights({ rootPath, path }, highlights).then((saved) => {
      if (!saved) toast.error(t("pdfHighlightSaveFailed"))
    })
    dirtyRef.current = false
  }, [highlights, path, rootPath, t])

  const handlePickColor = useCallback(
    (
      color: string,
      comment?: string,
      passedGeometry?: PdfSelectionGeometry | null
    ): boolean => {
      const geometry = passedGeometry ?? captureCurrentSelection()
      if (!geometry || geometry.pages.size === 0) {
        toast.error(t("pdfHighlightSelectionUnavailable"))
        return false
      }

      const created: PdfHighlight[] = []
      for (const [page, rects] of geometry.pages) {
        const highlight = createHighlight(page, rects, geometry.quote, color)
        if (comment) highlight.comment = comment
        created.push(highlight)
      }
      if (created.length === 0) {
        toast.error(t("pdfHighlightSelectionUnavailable"))
        return false
      }

      setHighlights((prev) => [...prev, ...created])
      dirtyRef.current = true
      lastSelectionRef.current = null
      return true
    },
    [captureCurrentSelection, t]
  )

  const handleHighlightClick = useCallback(
    (highlight: PdfHighlight, anchor?: DOMRect) => {
      // 点击已有高亮：带注释的打开编辑卡片，纯高亮的没有可编辑内容
      if (!highlight.comment?.trim() && highlight.kind !== "note") return
      setEditingHighlightId(highlight.id)
      setEditingAnchor(
        anchor
          ? {
              left: anchor.left,
              top: anchor.top,
              right: anchor.right,
              bottom: anchor.bottom,
            }
          : null
      )
    },
    []
  )

  const handleSaveComment = useCallback(
    (comment: string) => {
      if (!editingHighlightId) return
      setHighlights((prev) =>
        prev.map((highlight) =>
          highlight.id === editingHighlightId
            ? {
                ...highlight,
                comment: comment || undefined,
                updatedAt: new Date().toISOString(),
              }
            : highlight
        )
      )
      dirtyRef.current = true
      setEditingHighlightId(null)
      setEditingAnchor(null)
    },
    [editingHighlightId]
  )

  const handleDeleteHighlight = useCallback(() => {
    if (!editingHighlightId) return
    setHighlights((prev) =>
      prev.filter((highlight) => highlight.id !== editingHighlightId)
    )
    dirtyRef.current = true
    setEditingHighlightId(null)
    setEditingAnchor(null)
  }, [editingHighlightId])

  const handleDeleteHighlightById = useCallback((highlightId: string) => {
    setHighlights((prev) =>
      prev.filter((highlight) => highlight.id !== highlightId)
    )
    dirtyRef.current = true
  }, [])

  const handleCloseCommentEditor = useCallback(() => {
    setEditingHighlightId(null)
    setEditingAnchor(null)
  }, [])

  // pointer 通用动作插槽：PDF 选中时展示「高亮」（调色板 + 可选注释）
  const pointer = useOptionalPointer()
  const highlightAction = useMemo<PointerSelectionAction>(
    () => ({
      id: "pdf-highlight",
      matches: (selection) => selection.source?.span?.unit === "page",
      label: t("pdfHighlight"),
      icon: <Highlighter className="h-3.5 w-3.5 shrink-0 text-yellow-500" />,
      panel: ({ closeMenu }) => {
        const currentGeometry = captureCurrentSelection()
        return (
          <PdfHighlightPalette
            onPick={(color, comment) => {
              if (handlePickColor(color, comment, currentGeometry)) closeMenu()
            }}
          />
        )
      },
    }),
    [captureCurrentSelection, handlePickColor, t]
  )

  useEffect(() => {
    if (!pointer) return
    const unregisterHighlight = pointer.registerSelectionAction(highlightAction)
    return () => {
      unregisterHighlight()
    }
  }, [pointer, highlightAction])

  const editingHighlight = useMemo(
    () =>
      editingHighlightId
        ? (highlights.find(
            (highlight) => highlight.id === editingHighlightId
          ) ?? null)
        : null,
    [editingHighlightId, highlights]
  )

  const setPage = useCallback(
    (pageNumber: number) => {
      const viewer = viewerRef.current
      if (!viewer || total < 1) return
      viewer.currentPageNumber = Math.min(total, Math.max(1, pageNumber))
    },
    [total]
  )

  const stepZoom = useCallback((direction: "in" | "out") => {
    const viewer = viewerRef.current
    if (!viewer) return
    const next =
      direction === "in"
        ? Math.min(MAX_SCALE, viewer.currentScale * SCALE_STEP)
        : Math.max(MIN_SCALE, viewer.currentScale / SCALE_STEP)
    fitWidthRef.current = false
    viewer.currentScale = next
  }, [])

  useCtrlWheelZoom(containerRef, stepZoom)

  const applyFitWidth = useCallback(() => {
    const viewer = viewerRef.current
    if (!viewer) return
    fitWidthRef.current = true
    viewer.currentScaleValue = "page-width"
  }, [])

  const saveInkNow = useCallback(async () => {
    if (!pdfDoc) return
    if (inkSavingRef.current) {
      inkResaveQueuedRef.current = true
      return
    }
    inkSavingRef.current = true
    setInkSaving(true)
    try {
      do {
        inkResaveQueuedRef.current = false
        const serialized = await ink.serialize()
        if (!serialized) break
        const target = `${rootPath.replace(/[\\/]+$/, "")}/${path}`
        // 写盘前先登记自写回声与本地时间窗：远程 SSE 文件变更事件往往比 saveBinaryFile
        // 的响应更早到达，且大文件截断+写入可能拆出多次 inotify 事件。
        lastSelfInkWriteAtRef.current = Date.now()
        workspaceFileRuntime.noteResourceSelfWrite(target)
        await saveBinaryFile(target, serialized.bytes, serialized.keep)
        lastSelfInkWriteAtRef.current = Date.now()
        workspaceFileRuntime.noteResourceSelfWrite(target)
        ink.markSaved(serialized.revision)
        retirePdfSessions({ rootPath, path })
      } while (inkResaveQueuedRef.current)
    } catch {
      toast.error(t("pdfInkSaveFailed"))
    } finally {
      inkSavingRef.current = false
      setInkSaving(false)
    }
  }, [ink, path, pdfDoc, rootPath, t])

  // 手写停笔 2 秒自动落盘，避免不点退出按钮直接刷新/切后台丢失全部笔迹
  useEffect(() => {
    if (!pdfDoc || ink.changeRevision === 0) return
    const timer = window.setTimeout(() => {
      void saveInkNow()
    }, 2000)
    return () => window.clearTimeout(timer)
  }, [ink.changeRevision, pdfDoc, saveInkNow])

  // 切后台 / 失焦 / 刷新前立即补存未落盘笔迹
  useEffect(() => {
    if (!pdfDoc) return
    const flushInk = () => {
      if (ink.changeRevision > 0) void saveInkNow()
    }
    const onVisibility = () => {
      if (document.visibilityState === "hidden") flushInk()
    }
    window.addEventListener("blur", flushInk)
    window.addEventListener("pagehide", flushInk)
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      window.removeEventListener("blur", flushInk)
      window.removeEventListener("pagehide", flushInk)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [ink.changeRevision, pdfDoc, saveInkNow])

  const toggleInk = useCallback(async () => {
    if (!pdfDoc || inkSaving) return
    if (!ink.inking) {
      setInking(true)
      return
    }
    setInking(false)
    await saveInkNow()
  }, [ink.inking, inkSaving, pdfDoc, saveInkNow, setInking])

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden">
      {status === "ready" && inkAvailable && (
        <FileTabButton
          icon={PenLine}
          label={inkSaving ? t("pdfInkSaving") : t("pdfInk")}
          onClick={() => void toggleInk()}
          pressed={ink.inking}
        />
      )}
      {status === "ready" && (
        <FileViewerToolbar>
          <div className="flex h-full min-w-0 items-center gap-0.5 overflow-x-auto px-3">
            {ink.inking && (
              <>
                {INK_COLORS.map((color) => {
                  const active = ink.mode === "pen" && ink.color === color.value
                  return (
                    <button
                      key={color.value}
                      type="button"
                      onClick={() => {
                        ink.setMode("pen")
                        ink.setColor(color.value)
                      }}
                      className={FILE_TOOLBAR_BUTTON}
                      aria-label={t(color.label)}
                      title={t(color.label)}
                      aria-pressed={active}
                    >
                      <span
                        className={cn(
                          "h-3.5 w-3.5 rounded-full",
                          active &&
                            "ring-2 ring-primary ring-offset-1 ring-offset-background"
                        )}
                        style={{ backgroundColor: color.value }}
                      />
                    </button>
                  )
                })}
                {(
                  [
                    {
                      mode: "highlighter",
                      icon: Highlighter,
                      label: "pdfInkHighlighter",
                    },
                    { mode: "eraser", icon: Eraser, label: "pdfInkEraser" },
                  ] as const
                ).map(({ mode, icon: Icon, label }) => (
                  <button
                    key={mode}
                    type="button"
                    onClick={() => ink.setMode(mode)}
                    className={cn(
                      FILE_TOOLBAR_BUTTON,
                      ink.mode === mode && "text-primary"
                    )}
                    aria-label={t(label)}
                    title={t(label)}
                    aria-pressed={ink.mode === mode}
                  >
                    <Icon className="h-4 w-4" />
                  </button>
                ))}
                {INK_THICKNESS.map((thickness) => (
                  <button
                    key={thickness.value}
                    type="button"
                    onClick={() => ink.setWidth(thickness.value)}
                    className={cn(
                      FILE_TOOLBAR_BUTTON,
                      ink.width === thickness.value && "text-primary"
                    )}
                    aria-label={t(thickness.label)}
                    title={t(thickness.label)}
                    aria-pressed={ink.width === thickness.value}
                  >
                    <span
                      className="w-3.5 rounded-full bg-current"
                      style={{ height: Math.round(thickness.value * 1.5) }}
                    />
                  </button>
                ))}
                <button
                  type="button"
                  onClick={ink.undo}
                  disabled={!ink.canUndo}
                  className={FILE_TOOLBAR_BUTTON}
                  aria-label={t("pdfInkUndo")}
                  title={t("pdfInkUndo")}
                >
                  <Undo2 className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  onClick={ink.redo}
                  disabled={!ink.canRedo}
                  className={FILE_TOOLBAR_BUTTON}
                  aria-label={t("pdfInkRedo")}
                  title={t("pdfInkRedo")}
                >
                  <Redo2 className="h-4 w-4" />
                </button>
                <span className="mx-1 h-4 w-px shrink-0 bg-border" />
              </>
            )}
            <button
              type="button"
              onClick={() => setPage(activePage - 1)}
              disabled={activePage <= 1}
              className={FILE_TOOLBAR_BUTTON}
              aria-label={t("pdfPrevious")}
              title={t("pdfPrevious")}
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <input
              aria-label={t("pdfPage")}
              type="number"
              min={1}
              max={total || undefined}
              value={activePage}
              onChange={(event) => setPage(Number(event.target.value) || 1)}
              className="h-7 w-12 rounded border border-border bg-background px-1 text-center text-xs tabular-nums"
            />
            <span className="shrink-0 px-1 text-xs tabular-nums text-muted-foreground">
              / {total || "-"}
            </span>
            <button
              type="button"
              onClick={() => setPage(activePage + 1)}
              disabled={total < 1 || activePage >= total}
              className={FILE_TOOLBAR_BUTTON}
              aria-label={t("pdfNext")}
              title={t("pdfNext")}
            >
              <ChevronRight className="h-4 w-4" />
            </button>
            <ZoomControls
              value={Math.round(scale * 100)}
              min={MIN_SCALE * 100}
              max={MAX_SCALE * 100}
              onZoomIn={() => stepZoom("in")}
              onZoomOut={() => stepZoom("out")}
              zoomInLabel={t("pdfZoomIn")}
              zoomOutLabel={t("pdfZoomOut")}
            />
            <button
              type="button"
              onClick={applyFitWidth}
              className="shrink-0 rounded px-2 py-1 text-xs text-muted-foreground hover:bg-primary/8"
            >
              {t("pdfFitWidth")}
            </button>
          </div>
        </FileViewerToolbar>
      )}
      {status === "loading" && (
        <div className="p-3 text-sm text-muted-foreground">
          {t("pdfLoading")}
        </div>
      )}
      {status === "error" && (
        <div role="alert" className="p-3 text-sm">
          {t("pdfLoadFailed")}
          {error ? `: ${error}` : ""}
        </div>
      )}
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <div style={{ all: "revert" }}>
          <div
            ref={containerRef}
            className="pdf-viewer-container"
            onClickCapture={handleExternalLinkClick}
          >
            <div
              ref={(element) => {
                viewerElementRef.current = element
                setViewerElement(element)
              }}
              className="pdfViewer"
            />
          </div>
        </div>
      </div>
      <PdfHighlightLayer
        highlights={highlights}
        viewerElement={viewerElement}
        scale={scale}
        onDeleteHighlight={handleDeleteHighlightById}
        onHighlightClick={handleHighlightClick}
        onNoteClick={handleHighlightClick}
      />
      {editingHighlight ? (
        <PdfCommentEditor
          highlight={editingHighlight}
          anchor={editingAnchor}
          onSaveComment={handleSaveComment}
          onDeleteHighlight={handleDeleteHighlight}
          onClose={handleCloseCommentEditor}
        />
      ) : null}
    </div>
  )
}
