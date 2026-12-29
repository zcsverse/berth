"use client"

import {
  createContext,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from "react"
import { isTouchPrimary, useTouchPrimary } from "@/hooks/use-touch-primary"
import { toast } from "@/lib/notify"
import { useLocale, useTranslations } from "next-intl"
import {
  BookOpen,
  Copy,
  Sparkles,
  Languages,
  ExternalLink,
  FileCode2,
  FolderOpen,
  Link2,
  Search,
} from "lucide-react"

import { useSettingsWorkspace } from "@/contexts/settings-workspace-context"
import { toErrorMessage } from "@/lib/app-error"
import { usePluginErrorText } from "@/hooks/use-plugin-error-text"
import {
  cancelPluginAction,
  localizedTitle,
  runPluginAction,
  usePluginViewsStore,
  type PluginSelectionAction,
} from "@/lib/plugins/plugin-views"
import { normalizeWebReaderUrl } from "@/lib/web-document"
import { cn, randomUUID } from "@/lib/utils"
import { useToolsSettingsStore } from "@/stores/tools-settings-store"

import {
  isEditableTarget,
  isPointerOwnedTarget,
  isTerminalMouseTrackingTarget,
  readDomExcerpt,
  resolveContextMenuSelection,
  resolvePointerMode,
  selectionTouchesTarget,
  shouldInterceptContextMenu,
} from "./capture"
import { copyPlainToClipboard, copySourceToClipboard } from "./clipboard"
import {
  looksLikeFileReference,
  parseFileReference,
} from "./file-open-resolver"
import { pointerMenuItems } from "./menu"
import {
  computeMenuPosition,
  touchDockEdge,
  type MenuAnchor,
  type MenuPosition,
} from "./position"
import { normalizeSourceRef } from "./serialize"
import {
  SelectionActionPanel,
  type SelectionActionFooterAction,
  type SelectionActionPanelState,
} from "./selection-action-panel"
import type {
  PointerSelection,
  PointerSelectionAction,
  PointerSelectionActionContext,
  SourceRef,
} from "./types"
import { reportedSelectionRef } from "./reported-selection"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useAppUiStore } from "@/stores/app-ui-store"
import { resolveWorkspaceReference } from "@/lib/api"
import { openUrl } from "@/lib/platform"

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect

type PluginSelectionPanelRun = {
  key: string
  plugin: string
  hasSettings: boolean
  state: SelectionActionPanelState
}

type PointerMenuState = {
  anchor: MenuAnchor
  selection: PointerSelection
  pluginAction: PluginSelectionPanelRun | null
  /** 从网页里打开的：键盘焦点要移过来，否则收不到 Esc，也不知道用户点回了网页。 */
  takeFocus?: boolean
}

function estimateMenuSize(hasPluginAction: boolean, hasActionPanel: boolean) {
  if (hasPluginAction) return { width: 340, height: 200 }
  if (hasActionPanel) return { width: 280, height: 60 }
  return { width: 360, height: 36 }
}

function renderPluginActionIcon(icon?: string | null) {
  if (!icon) {
    return <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" />
  }
  if (icon.startsWith("data:")) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img src={icon} alt="" className="h-3.5 w-3.5 shrink-0 rounded-[2px]" />
    )
  }
  switch (icon) {
    case "languages":
      return <Languages className="h-3.5 w-3.5 shrink-0 text-primary" />
    case "search":
      return <Search className="h-3.5 w-3.5 shrink-0 text-primary" />
    case "book":
      return <BookOpen className="h-3.5 w-3.5 shrink-0 text-primary" />
    case "link":
      return <Link2 className="h-3.5 w-3.5 shrink-0 text-primary" />
    default:
      return <Sparkles className="h-3.5 w-3.5 shrink-0 text-primary" />
  }
}

const FOOTER_ACTION_ICONS = new Set([
  "bookmark",
  "star",
  "check",
  "sparkles",
  "volume",
])

let activePluginAudio: HTMLAudioElement | null = null
let activePluginAudioUrl: string | null = null

function stopPluginAudio(): void {
  if (activePluginAudio) {
    try {
      activePluginAudio.pause()
      activePluginAudio.src = ""
    } catch {
      // 忽略释放错误
    }
    activePluginAudio = null
  }
  if (activePluginAudioUrl) {
    try {
      URL.revokeObjectURL(activePluginAudioUrl)
    } catch {
      // 忽略释放错误
    }
    activePluginAudioUrl = null
  }
  if (
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof window.speechSynthesis?.cancel === "function"
  ) {
    try {
      window.speechSynthesis.cancel()
    } catch {
      // 忽略系统语音取消错误
    }
  }
}

function base64ToBlobUrl(base64: string, mimeType: string): string {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return URL.createObjectURL(new Blob([bytes], { type: mimeType }))
}

function clampPlaybackRate(raw: unknown): number {
  const n = typeof raw === "number" ? raw : Number(raw)
  if (!Number.isFinite(n)) return 1
  return Math.min(2, Math.max(0.5, n))
}

async function playPluginAudioResult(raw: unknown): Promise<boolean> {
  if (!raw || typeof raw !== "object") return false
  const record = raw as Record<string, unknown>

  const audioSpec =
    record.audio && typeof record.audio === "object"
      ? (record.audio as Record<string, unknown>)
      : null
  const base64 =
    typeof audioSpec?.base64 === "string" ? audioSpec.base64.trim() : ""
  if (base64) {
    const mimeType =
      typeof audioSpec?.mimeType === "string" && audioSpec.mimeType.trim()
        ? audioSpec.mimeType.trim()
        : "audio/mpeg"
    const rate = clampPlaybackRate(record.rate ?? audioSpec?.rate)
    stopPluginAudio()
    const blobUrl = base64ToBlobUrl(base64, mimeType)
    const audio = new Audio(blobUrl)
    audio.playbackRate = rate
    activePluginAudio = audio
    activePluginAudioUrl = blobUrl
    const cleanup = () => {
      if (activePluginAudio === audio) activePluginAudio = null
      if (activePluginAudioUrl === blobUrl) {
        URL.revokeObjectURL(blobUrl)
        activePluginAudioUrl = null
      }
    }
    await new Promise<void>((resolve, reject) => {
      audio.onended = () => {
        cleanup()
        resolve()
      }
      audio.onerror = () => {
        cleanup()
        reject(new Error("Audio playback failed"))
      }
      void audio.play().catch((err) => {
        cleanup()
        reject(err instanceof Error ? err : new Error(String(err)))
      })
    })
    return true
  }

  const speakSpec =
    record.speak && typeof record.speak === "object"
      ? (record.speak as Record<string, unknown>)
      : null
  const speakText =
    typeof speakSpec?.text === "string" ? speakSpec.text.trim() : ""
  if (speakText) {
    if (
      typeof window === "undefined" ||
      !("speechSynthesis" in window) ||
      typeof SpeechSynthesisUtterance === "undefined"
    ) {
      throw new Error("Speech synthesis is not available in this environment")
    }
    stopPluginAudio()
    const utterance = new SpeechSynthesisUtterance(speakText)
    const lang =
      typeof speakSpec?.lang === "string" ? speakSpec.lang.trim() : ""
    if (lang) utterance.lang = lang
    utterance.rate = clampPlaybackRate(record.rate ?? speakSpec?.rate)
    const voices = window.speechSynthesis.getVoices?.() ?? []
    const preferredVoice =
      typeof speakSpec?.voice === "string" ? speakSpec.voice.trim() : ""
    if (voices.length > 0) {
      let matched = preferredVoice
        ? voices.find(
            (v) => v.name === preferredVoice || v.voiceURI === preferredVoice
          )
        : undefined
      if (!matched && lang) {
        const lower = lang.toLowerCase()
        const base = lower.split("-")[0]
        matched =
          voices.find((v) => v.lang.toLowerCase() === lower) ??
          voices.find((v) => v.lang.toLowerCase().startsWith(base))
      }
      if (matched) utterance.voice = matched
    }
    await new Promise<void>((resolve, reject) => {
      utterance.onend = () => resolve()
      utterance.onerror = (ev) => {
        if (ev.error === "canceled" || ev.error === "interrupted") {
          resolve()
        } else {
          reject(new Error(ev.error || "Speech synthesis failed"))
        }
      }
      window.speechSynthesis.speak(utterance)
    })
    return true
  }

  return false
}

function parseFooterActions(
  raw: unknown
): SelectionActionFooterAction[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: SelectionActionFooterAction[] = []
  for (const item of raw) {
    if (!item || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === "string" ? rec.id.trim() : ""
    const title = typeof rec.title === "string" ? rec.title.trim() : ""
    const script = typeof rec.script === "string" ? rec.script.trim() : ""
    if (!id || !title || !script) continue
    const doneTitle =
      typeof rec.doneTitle === "string" && rec.doneTitle.trim()
        ? rec.doneTitle.trim()
        : undefined
    const icon =
      typeof rec.icon === "string" && FOOTER_ACTION_ICONS.has(rec.icon)
        ? (rec.icon as SelectionActionFooterAction["icon"])
        : undefined
    const done = typeof rec.done === "boolean" ? rec.done : undefined
    const repeatable =
      typeof rec.repeatable === "boolean" ? rec.repeatable : undefined
    const autoRun = typeof rec.autoRun === "boolean" ? rec.autoRun : undefined
    out.push({
      id,
      title,
      doneTitle,
      icon,
      script,
      input: rec.input,
      done,
      repeatable,
      autoRun,
    })
  }
  return out.length > 0 ? out : undefined
}

function parsePluginSelectionResult(raw: unknown): {
  text: string
  copyText: string
  meta?: string | null
  openSettings?: boolean
  actions?: SelectionActionFooterAction[]
} {
  if (typeof raw === "string") {
    const trimmed = raw.trim()
    if (!trimmed) throw new Error("Empty result")
    return { text: trimmed, copyText: trimmed }
  }
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>
    const text = typeof record.text === "string" ? record.text.trim() : ""
    if (!text) throw new Error("Empty result")
    const copyText =
      typeof record.copyText === "string" && record.copyText.trim()
        ? record.copyText
        : text
    const meta =
      typeof record.meta === "string" && record.meta.trim()
        ? record.meta.trim()
        : null
    const openSettings =
      typeof record.openSettings === "boolean" ? record.openSettings : undefined
    const actions = parseFooterActions(record.actions)
    return { text, copyText, meta, openSettings, actions }
  }
  throw new Error("Invalid plugin action result")
}

interface PointerContextValue {
  reportSelection: (selection: PointerSelection | null) => void
  copySource: (ref: SourceRef) => Promise<boolean>
  /** 在父页面弹出菜单（给右键事件不冒泡到父页面的沙箱 iframe 预览用）。 */
  showMenu: (
    selection: PointerSelection,
    /** `right` / `bottom` 给出时菜单贴着整块外框 */
    position: { x: number; y: number; right?: number; bottom?: number },
    /** 打开后直接执行这个插件动作，并把键盘焦点移到菜单上 */
    run?: PluginSelectionAction
    /** 返回的函数只关这次打开的菜单；已经换成别的菜单时什么都不做。 */
  ) => () => void
  /** 注册通用选区动作（如 PDF 高亮）；返回注销函数。 */
  registerSelectionAction: (action: PointerSelectionAction) => () => void
}

const PointerContext = createContext<PointerContextValue | null>(null)

function isInsideComposer(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(".berth-composer"))
}

/**
 * 动作面板体：把业务面板组件作为 prop 传入并以 JSX 渲染。
 * 不直接调 `activeAction.panel(...)`，避免 React Compiler 对渲染期
 * 方法调用的 refs 误判。
 */
function PanelBody({
  PanelComponent,
  selection,
  actionId,
  setActionPanel,
  closeMenu,
}: {
  PanelComponent: ComponentType<PointerSelectionActionContext>
  selection: PointerSelection
  actionId: string
  setActionPanel: (id: string | null) => void
  closeMenu: () => void
}) {
  return (
    <PanelComponent
      selection={selection}
      openPanel={() => setActionPanel(actionId)}
      closeMenu={closeMenu}
      backToMenu={() => setActionPanel(null)}
    />
  )
}

export function PointerProvider({ children }: { children: ReactNode }) {
  const t = useTranslations("Pointer")
  const pluginErrorText = usePluginErrorText()
  const locale = useLocale()
  const { openSettings } = useSettingsWorkspace()
  const { openFilePreview } = useWorkspaceRuntimeActions()
  const pluginSelectionActions = usePluginViewsStore(
    (state) => state.selectionActions
  )

  const activeFolderId = useAppWorkspaceStore((s) => s.activeFolderId)
  const allFolders = useAppWorkspaceStore((s) => s.allFolders)
  const activeFolder = useMemo(
    () => allFolders.find((f) => f.id === activeFolderId) ?? null,
    [allFolders, activeFolderId]
  )

  const pluginActionRunRef = useRef<{ gen: number; runId: string | null }>({
    gen: 0,
    runId: null,
  })
  const menuRef = useRef<HTMLDivElement | null>(null)
  const [menu, setMenu] = useState<PointerMenuState | null>(null)
  const [pos, setPos] = useState<MenuPosition | null>(null)
  const [actions, setActions] = useState<PointerSelectionAction[]>([])
  const [actionPanel, setActionPanel] = useState<string | null>(null)
  const actionPanelRef = useRef<string | null>(null)
  useEffect(() => {
    actionPanelRef.current = actionPanel
  }, [actionPanel])

  // 胶囊菜单打开目标：URL 同步判定；文件/目录引用交给后端按磁盘实况
  // 解析（无内存索引，天然覆盖 gitignored 与新建文件）。异步到达，晚于
  // 菜单渲染一瞬属预期——按钮在结果返回时出现。
  const syncOpenTarget = useMemo(() => {
    if (!menu) return null
    const url = normalizeWebReaderUrl(menu.selection.excerpt)
    return url ? { kind: "url" as const, url } : null
  }, [menu])

  const excerpt = menu?.selection.excerpt ?? null
  const [resolvedOpenTarget, setResolvedOpenTarget] = useState<
    | {
        kind: "file" | "dir"
        absPath: string
        relPath: string
        line: number | undefined
      }
    | { kind: "file-search"; query: string }
    | null
  >(null)
  /* eslint-disable react-hooks/set-state-in-effect */
  useEffect(() => {
    if (excerpt == null || !looksLikeFileReference(excerpt)) {
      setResolvedOpenTarget(null)
      return
    }
    const parsed = parseFileReference(excerpt)
    if (!parsed) {
      setResolvedOpenTarget(null)
      return
    }

    // 相对路径没有工作区根就无法拼出绝对路径，交由文件树搜索兜底。
    if (!parsed.isAbsolute && !activeFolder?.path) {
      setResolvedOpenTarget(null)
      return
    }

    let canceled = false
    ;(async () => {
      try {
        const matches = await resolveWorkspaceReference(
          parsed.isAbsolute ? "" : (activeFolder?.path ?? ""),
          parsed.path
        )
        if (canceled) return

        if (matches.length === 1) {
          const [match] = matches
          setResolvedOpenTarget({
            kind: match.kind === "dir" ? "dir" : "file",
            absPath: match.abs_path,
            relPath: match.rel_path,
            line: parsed.line,
          })
        } else if (matches.length > 1) {
          // 歧义不猜：交给文件树搜索框展示全部候选。
          setResolvedOpenTarget({ kind: "file-search", query: parsed.path })
        } else {
          setResolvedOpenTarget(null)
        }
      } catch {
        if (!canceled) setResolvedOpenTarget(null)
      }
    })()

    return () => {
      canceled = true
    }
  }, [excerpt, activeFolder?.path])
  /* eslint-enable react-hooks/set-state-in-effect */

  // 来源报告选区没了时要再对一次菜单：selectionchange 那一刻上报还在（预览层合并到下一帧才报），
  // 菜单因此留着；iOS 轻点旁边时就成了关不掉、非得点一项的菜单。
  // 只在「有 → 没了」时对：不少来源在按 pointer 依赖的 effect 清理里报 null，
  // 菜单一变 pointer 就变，每次都对会互相触发到 React 报更新过深。
  const syncMenuRef = useRef<(() => void) | null>(null)
  const reportSelection = useCallback((selection: PointerSelection | null) => {
    const had = reportedSelectionRef.current
    reportedSelectionRef.current = selection
    if (!selection && had) syncMenuRef.current?.()
  }, [])

  const registerSelectionAction = useCallback(
    (action: PointerSelectionAction) => {
      setActions((prev) =>
        prev.some((a) => a.id === action.id) ? prev : [...prev, action]
      )
      let removed = false
      return () => {
        if (removed) return
        removed = true
        setActions((prev) => prev.filter((a) => a.id !== action.id))
      }
    },
    []
  )

  const copySource = useCallback(
    async (ref: SourceRef) => {
      const normalized = normalizeSourceRef(ref)
      if (!normalized) return false
      const ok = await copySourceToClipboard(normalized)
      if (!ok) toast.error(t("copyFailed"))
      return ok
    },
    [t]
  )

  // 经 ref 调用：showMenu 不能随它变，来源的 effect 依赖 showMenu
  const runPluginActionRef = useRef<
    ((action: PluginSelectionAction, text: string) => void) | null
  >(null)
  const closeMenuRef = useRef<(() => void) | null>(null)
  const shownSelectionRef = useRef<PointerSelection | null>(null)
  useEffect(() => {
    shownSelectionRef.current = menu?.selection ?? null
  }, [menu])
  const showMenu = useCallback(
    (
      selection: PointerSelection,
      position: { x: number; y: number; right?: number; bottom?: number },
      run?: PluginSelectionAction
    ) => {
      if (!shouldInterceptContextMenu(selection)) return () => {}
      setActionPanel(null)
      setMenu({
        anchor: {
          left: position.x,
          top: position.y,
          right: position.right ?? position.x,
          bottom: position.bottom ?? position.y,
        },
        selection,
        pluginAction: null,
        takeFocus: Boolean(run),
      })
      if (run) runPluginActionRef.current?.(run, selection.excerpt)
      return () => {
        if (shownSelectionRef.current === selection) closeMenuRef.current?.()
      }
    },
    []
  )

  const cancelRunningPluginAction = useCallback(() => {
    pluginActionRunRef.current.gen += 1
    const runId = pluginActionRunRef.current.runId
    pluginActionRunRef.current.runId = null
    if (runId) {
      void cancelPluginAction(runId).catch(() => {})
    }
  }, [])

  const closeMenu = useCallback(() => {
    stopPluginAudio()
    cancelRunningPluginAction()
    setActionPanel(null)
    setMenu(null)
    setPos(null)
    // 菜单关闭即清空解析目标，避免下次选区短暂复用旧结果。
    setResolvedOpenTarget(null)
  }, [cancelRunningPluginAction])
  useEffect(() => {
    closeMenuRef.current = closeMenu
  }, [closeMenu])

  const isPointerDownRef = useRef(false)

  const syncMenuWithSelection = useCallback(
    (target?: EventTarget | null) => {
      if (typeof window === "undefined") return
      if (
        (menuRef.current &&
          document.activeElement &&
          menuRef.current.contains(document.activeElement)) ||
        isEditableTarget(document.activeElement) ||
        actionPanelRef.current
      ) {
        return
      }
      const domSelection = window.getSelection()
      if (
        !domSelection ||
        domSelection.isCollapsed ||
        domSelection.rangeCount === 0
      ) {
        if (menu) {
          if (reportedSelectionRef.current?.excerpt.trim()) return
          closeMenu()
        }
        return
      }

      const text = domSelection.toString().trim()
      if (!text) {
        if (menu) {
          if (reportedSelectionRef.current?.excerpt.trim()) return
          closeMenu()
        }
        return
      }

      if (isPointerDownRef.current) return

      try {
        const range = domSelection.getRangeAt(0)
        const rect = range.getBoundingClientRect()
        if (rect.width === 0 || rect.height === 0) return

        const rangeTarget =
          range.commonAncestorContainer instanceof Element
            ? range.commonAncestorContainer
            : range.commonAncestorContainer.parentElement
        const checkTarget = target instanceof Element ? target : rangeTarget

        if (
          isInsideComposer(checkTarget) ||
          isInsideComposer(rangeTarget) ||
          isEditableTarget(checkTarget) ||
          isEditableTarget(rangeTarget)
        ) {
          return
        }

        // editor 与 terminal 模式禁止左键划选自动弹浮条，避免打断编码或终端操作。
        // 触屏没有右键，只读的 editor（正在输入的上面已排除）选中后就弹。
        const suppressEditor = !isTouchPrimary()
        const targetMode = resolvePointerMode(checkTarget)
        const rangeMode = resolvePointerMode(rangeTarget)
        if (
          (suppressEditor &&
            (targetMode === "editor" || rangeMode === "editor")) ||
          targetMode === "terminal" ||
          rangeMode === "terminal"
        ) {
          return
        }

        const resolved = resolveContextMenuSelection({
          liveExcerpt: text,
          liveTouchesTarget: true,
          reported: reportedSelectionRef.current,
          onOwnedSurface: isPointerOwnedTarget(checkTarget),
        }) || {
          excerpt: text,
          editable: false,
          source: null,
        }

        setMenu({
          anchor: {
            left: rect.left,
            top: rect.top,
            right: rect.right,
            bottom: rect.bottom,
          },
          selection: resolved,
          pluginAction: null,
        })
      } catch {
        // ignore getBoundingClientRect errors
      }
    },
    [closeMenu, menu]
  )

  useEffect(() => {
    const onPointerDown = (event: MouseEvent | PointerEvent) => {
      if (menuRef.current && menuRef.current.contains(event.target as Node)) {
        return
      }
      isPointerDownRef.current = true
      if (menu) {
        closeMenu()
      }
    }

    const onPointerUp = (event: MouseEvent | PointerEvent) => {
      isPointerDownRef.current = false
      if (menuRef.current && menuRef.current.contains(event.target as Node)) {
        return
      }
      if (event.button !== 0 || event.ctrlKey) {
        return
      }
      setTimeout(() => {
        syncMenuWithSelection(event.target)
      }, 10)
    }

    const onContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented) return
      // 触屏长按留给系统选字。看设备而不看事件：安卓松开选区手柄时会再发一次标成鼠标的 contextmenu。
      if (isTouchPrimary()) return
      if (isInsideComposer(event.target)) return

      const mode = resolvePointerMode(event.target)
      // 终端处于鼠标追踪模式（全屏 TUI）时，普通右键直通 TUI；按住 Shift 才归宿主拦截。
      if (
        mode === "terminal" &&
        isTerminalMouseTrackingTarget(event.target) &&
        !event.shiftKey
      ) {
        return
      }
      // 可编辑区交给系统编辑菜单（剪切 / 粘贴 / 全选只有它有）；xterm 的隐藏 textarea 不算。
      if (mode !== "terminal" && isEditableTarget(event.target)) return

      const selection = resolveContextMenuSelection({
        liveExcerpt: readDomExcerpt(),
        liveTouchesTarget: selectionTouchesTarget(event.target),
        reported: reportedSelectionRef.current,
        onOwnedSurface: isPointerOwnedTarget(event.target),
      })
      if (!shouldInterceptContextMenu(selection)) return
      if (!selection) return

      event.preventDefault()
      event.stopPropagation()
      setMenu({
        anchor: {
          left: event.clientX,
          top: event.clientY,
          right: event.clientX,
          bottom: event.clientY,
        },
        selection,
        pluginAction: null,
      })
    }

    const onSelectionChange = () => {
      if (
        (menuRef.current &&
          document.activeElement &&
          menuRef.current.contains(document.activeElement)) ||
        isEditableTarget(document.activeElement) ||
        actionPanelRef.current
      ) {
        return
      }
      const excerpt = readDomExcerpt().trim()
      if (!excerpt) {
        if (isPointerOwnedTarget(document.activeElement)) return
        if (reportedSelectionRef.current?.excerpt.trim()) return
        reportedSelectionRef.current = null
        if (menu) {
          closeMenu()
        }
        return
      }
      if (!isPointerDownRef.current) {
        // 查看器也监听 selectionchange，等它们报完选区再读，否则拿到的是上一次的出处。
        setTimeout(() => syncMenuWithSelection(), 10)
      }
    }

    const onScroll = () => {
      if (menu) {
        closeMenu()
      }
    }

    syncMenuRef.current = onSelectionChange
    document.addEventListener("pointerdown", onPointerDown)
    document.addEventListener("pointerup", onPointerUp)
    document.addEventListener("mouseup", onPointerUp)
    document.addEventListener("mousedown", onPointerDown)
    document.addEventListener("contextmenu", onContextMenu, true)
    document.addEventListener("selectionchange", onSelectionChange)
    window.addEventListener("scroll", onScroll, true)
    return () => {
      document.removeEventListener("pointerdown", onPointerDown)
      document.removeEventListener("pointerup", onPointerUp)
      document.removeEventListener("mouseup", onPointerUp)
      document.removeEventListener("mousedown", onPointerDown)
      document.removeEventListener("contextmenu", onContextMenu, true)
      document.removeEventListener("selectionchange", onSelectionChange)
      window.removeEventListener("scroll", onScroll, true)
      syncMenuRef.current = null
    }
  }, [closeMenu, menu, syncMenuWithSelection])

  const focusBeforeMenuRef = useRef<HTMLElement | null>(null)
  const focusedSelection = menu?.takeFocus ? menu.selection : null
  useEffect(() => {
    const element = menuRef.current
    if (!focusedSelection || !element) return
    if (!element.contains(document.activeElement))
      focusBeforeMenuRef.current = document.activeElement as HTMLElement | null
    element.focus({ preventScroll: true })
    // 点进 `<webview>` 主界面收不到指针事件，只能从焦点去向判断；失焦那一刻去向还没定，等一拍
    let timer = 0
    const onFocusOut = () => {
      clearTimeout(timer)
      timer = window.setTimeout(() => {
        if (document.activeElement?.tagName === "WEBVIEW") closeMenu()
      })
    }
    element.addEventListener("focusout", onFocusOut)
    return () => {
      clearTimeout(timer)
      element.removeEventListener("focusout", onFocusOut)
    }
  }, [closeMenu, focusedSelection])

  useEffect(() => {
    if (!menu) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      closeMenu()
      if (menu.takeFocus) focusBeforeMenuRef.current?.focus()
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [menu, closeMenu])

  const handleCopyContent = useCallback(() => {
    if (!menu) return
    const text = menu.selection.excerpt
    void copyPlainToClipboard(text).then((ok) => {
      if (!ok) toast.error(t("copyFailed"))
    })
    closeMenu()
  }, [menu, closeMenu, t])

  const handleCopySource = useCallback(() => {
    if (!menu?.selection.source) return
    void copySource({
      ...menu.selection.source,
      excerpt: menu.selection.source.excerpt || menu.selection.excerpt,
    })
    closeMenu()
  }, [menu, copySource, closeMenu])

  const executePluginFooterAction = useCallback(
    (
      pluginId: string,
      panelKey: string,
      footerAction: SelectionActionFooterAction
    ) => {
      const setStatus = (status: "idle" | "running" | "done" | "error") => {
        setMenu((prev) => {
          if (
            !prev?.pluginAction ||
            prev.pluginAction.key !== panelKey ||
            prev.pluginAction.state.status !== "done"
          ) {
            return prev
          }
          return {
            ...prev,
            pluginAction: {
              ...prev.pluginAction,
              state: {
                ...prev.pluginAction.state,
                actionStates: {
                  ...prev.pluginAction.state.actionStates,
                  [footerAction.id]: status,
                },
              },
            },
          }
        })
      }
      setStatus("running")
      const project = activeFolder
        ? {
            id: String(activeFolder.id),
            name: activeFolder.name,
            root: activeFolder.path,
          }
        : null
      void runPluginAction({
        plugin: pluginId,
        script: footerAction.script,
        input: footerAction.input,
        project,
      })
        .then(async (raw) => {
          await playPluginAudioResult(raw)
          setStatus(footerAction.repeatable ? "idle" : "done")
        })
        .catch((error) => {
          setStatus(footerAction.repeatable ? "idle" : "error")
          toast.error(pluginErrorText(error) || t("actionFailed"))
        })
    },
    [activeFolder, t, pluginErrorText]
  )

  const handleRunPluginAction = useCallback(
    (action: PluginSelectionAction, text: string) => {
      const key = `${action.plugin}/${action.id}`
      cancelRunningPluginAction()
      const gen = pluginActionRunRef.current.gen
      const runId = randomUUID()
      pluginActionRunRef.current.runId = runId
      setMenu((prev) =>
        prev
          ? {
              ...prev,
              pluginAction: {
                key,
                plugin: action.plugin,
                hasSettings: action.hasSettings,
                state: { status: "loading" },
              },
            }
          : prev
      )
      const project = activeFolder
        ? {
            id: String(activeFolder.id),
            name: activeFolder.name,
            root: activeFolder.path,
          }
        : null
      void runPluginAction({
        plugin: action.plugin,
        script: action.script,
        input: { text, locale },
        project,
        runId,
      })
        .then((raw) => {
          if (pluginActionRunRef.current.gen !== gen) return
          pluginActionRunRef.current.runId = null
          const parsed = parsePluginSelectionResult(raw)
          setMenu((prev) =>
            prev
              ? {
                  ...prev,
                  pluginAction: {
                    key,
                    plugin: action.plugin,
                    hasSettings: action.hasSettings,
                    state: {
                      status: "done",
                      text: parsed.text,
                      copyText: parsed.copyText,
                      meta: parsed.meta,
                      openSettings: parsed.openSettings,
                      actions: parsed.actions,
                    },
                  },
                }
              : prev
          )
          const autoAction = parsed.actions?.find((item) => item.autoRun)
          if (autoAction) {
            executePluginFooterAction(action.plugin, key, autoAction)
          }
        })
        .catch((error) => {
          if (pluginActionRunRef.current.gen !== gen) return
          pluginActionRunRef.current.runId = null
          const message = pluginErrorText(error) || t("actionFailed")
          setMenu((prev) =>
            prev
              ? {
                  ...prev,
                  pluginAction: {
                    key,
                    plugin: action.plugin,
                    hasSettings: action.hasSettings,
                    state: { status: "error", message },
                  },
                }
              : prev
          )
        })
    },
    [
      activeFolder,
      cancelRunningPluginAction,
      executePluginFooterAction,
      locale,
      t,
      pluginErrorText,
    ]
  )
  useEffect(() => {
    runPluginActionRef.current = handleRunPluginAction
  }, [handleRunPluginAction])

  const handleCopyPluginActionResult = useCallback(() => {
    if (menu?.pluginAction?.state.status !== "done") return
    const text = menu.pluginAction.state.copyText
    void copyPlainToClipboard(text).then((ok) => {
      if (!ok) toast.error(t("copyFailed"))
    })
    closeMenu()
  }, [menu, t, closeMenu])

  const handleRunPluginFooterAction = useCallback(
    (footerAction: SelectionActionFooterAction) => {
      const current = menu?.pluginAction
      if (!current || current.state.status !== "done") return
      executePluginFooterAction(current.plugin, current.key, footerAction)
    },
    [executePluginFooterAction, menu?.pluginAction]
  )

  const handleOpenPluginActionSettings = useCallback(() => {
    const pluginId = menu?.pluginAction?.plugin
    closeMenu()
    if (pluginId) {
      useToolsSettingsStore.getState().openToolConfig(pluginId)
    }
    openSettings("tools")
  }, [closeMenu, menu, openSettings])

  const value = useMemo(
    () => ({
      reportSelection,
      copySource,
      showMenu,
      registerSelectionAction,
    }),
    [copySource, registerSelectionAction, reportSelection, showMenu]
  )

  const items = menu ? pointerMenuItems(menu.selection) : null

  const matchedActions = useMemo(() => {
    if (!menu) return []
    return actions.filter((action) => action.matches(menu.selection))
  }, [actions, menu])

  const activeAction = useMemo(() => {
    if (!menu || !actionPanel) return null
    return (
      actions.find(
        (action) => action.id === actionPanel && action.matches(menu.selection)
      ) ?? null
    )
  }, [actions, actionPanel, menu])

  // 打开按钮渲染条件：同步 URL 目标，或后端已解析出的唯一/歧义目标。
  const openTarget = syncOpenTarget ?? resolvedOpenTarget ?? null

  // 同步测量与定位计算：保证在浏览器绘制前精确按 DOM 尺寸定位，碰到边界时向内平移避免变形
  useIsomorphicLayoutEffect(() => {
    if (!menu || typeof window === "undefined") {
      setPos(null)
      return
    }

    const reposition = () => {
      const el = menuRef.current
      const fallback = estimateMenuSize(
        Boolean(menu.pluginAction),
        Boolean(activeAction)
      )
      const width = el?.offsetWidth || fallback.width
      const height = el?.offsetHeight || fallback.height

      const calculated = computeMenuPosition(
        menu.anchor,
        { width, height },
        { width: window.innerWidth, height: window.innerHeight }
      )
      setPos(calculated)
    }

    reposition()
    window.addEventListener("resize", reposition)
    return () => {
      window.removeEventListener("resize", reposition)
    }
  }, [
    menu?.anchor.left,
    menu?.anchor.top,
    menu?.anchor.right,
    menu?.anchor.bottom,
    menu?.pluginAction,
    actionPanel,
    items?.copySource,
    pluginSelectionActions.length,
    openTarget,
    activeAction,
  ])

  const effectivePos = useMemo(() => {
    if (!menu || typeof window === "undefined") return null
    if (pos) return pos
    return computeMenuPosition(
      menu.anchor,
      estimateMenuSize(Boolean(menu.pluginAction), Boolean(activeAction)),
      { width: window.innerWidth, height: window.innerHeight }
    )
  }, [menu, pos, activeAction])

  const touch = useTouchPrimary()
  const dockEdge =
    touch && menu ? touchDockEdge(menu.anchor, window.innerHeight) : null

  const handleOpenTargetClick = useCallback(() => {
    if (!openTarget) return
    closeMenu()
    if (openTarget.kind === "url") {
      void openUrl(openTarget.url).catch((error) => {
        toast.error(t("openFailed"), { description: toErrorMessage(error) })
      })
      return
    }
    if (openTarget.kind === "file-search") {
      useAppUiStore.getState().focusProjectFileSearch(openTarget.query)
      return
    }
    if (openTarget.kind === "dir") {
      // 文件树用工作区相对路径展开定位（树外路径 relPath 即 absPath，
      // 展不开但不报错）。
      useAppUiStore.getState().revealInFileTree(openTarget.relPath)
      return
    }
    void openFilePreview(openTarget.absPath, { line: openTarget.line }).catch(
      (error) => {
        toast.error(t("openFailed"), { description: toErrorMessage(error) })
      }
    )
  }, [closeMenu, openFilePreview, openTarget, t])

  const isPanelOpen = Boolean(
    menu?.pluginAction || (activeAction && activeAction.panel)
  )

  const renderToolbarPills = () => {
    const pills: Array<{ key: string; node: ReactNode }> = []

    if (items?.copyContent) {
      pills.push({
        key: "copy-content",
        node: (
          <button
            type="button"
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[13px] font-medium text-popover-foreground transition-colors hover:bg-accent hover:text-accent-foreground cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={handleCopyContent}
            title={t("copyContent")}
          >
            <Copy className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span className="shrink-0 whitespace-nowrap">
              {t("copyContent")}
            </span>
          </button>
        ),
      })
    }

    if (items?.copySource) {
      pills.push({
        key: "copy-source",
        node: (
          <button
            type="button"
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[13px] font-medium text-popover-foreground transition-colors hover:bg-accent hover:text-accent-foreground cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={handleCopySource}
            title={t("copyContentAndSource")}
          >
            <Sparkles className="h-3.5 w-3.5 shrink-0 text-amber-500" />
            <span className="shrink-0 whitespace-nowrap">
              {t("copyContentAndSource")}
            </span>
          </button>
        ),
      })
    }

    if (items?.copyContent) {
      for (const action of pluginSelectionActions) {
        const key = `${action.plugin}/${action.id}`
        const label = localizedTitle(action.title, locale)
        const isActive = menu?.pluginAction?.key === key
        pills.push({
          key: `plugin:${key}`,
          node: (
            <button
              type="button"
              className={cn(
                "flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[13px] font-medium transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-ring",
                isActive
                  ? "bg-primary/15 text-primary font-semibold"
                  : "text-popover-foreground hover:bg-accent hover:text-accent-foreground"
              )}
              onClick={() => {
                if (isActive) {
                  cancelRunningPluginAction()
                  setMenu((prev) =>
                    prev ? { ...prev, pluginAction: null } : prev
                  )
                } else {
                  setActionPanel(null)
                  handleRunPluginAction(action, menu!.selection.excerpt)
                }
              }}
              title={label}
            >
              {renderPluginActionIcon(action.icon)}
              <span className="shrink-0 whitespace-nowrap">{label}</span>
            </button>
          ),
        })
      }
    }

    if (openTarget) {
      pills.push({
        key: "open-target",
        node: (
          <button
            type="button"
            className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[13px] font-medium text-popover-foreground transition-colors hover:bg-accent hover:text-accent-foreground cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={handleOpenTargetClick}
            title={openTarget.kind === "url" ? t("openLink") : t("openFile")}
          >
            {openTarget.kind === "url" ? (
              <ExternalLink className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
            ) : openTarget.kind === "dir" ? (
              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
            ) : (
              <FileCode2 className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
            )}
            <span className="shrink-0 whitespace-nowrap">
              {openTarget.kind === "url" ? t("openLink") : t("openFile")}
            </span>
          </button>
        ),
      })
    }

    for (const action of matchedActions) {
      const isActive = actionPanel === action.id
      pills.push({
        key: `action:${action.id}`,
        node: (
          <button
            type="button"
            className={cn(
              "flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1 text-[13px] font-medium transition-colors cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-ring",
              isActive
                ? "bg-amber-500/15 text-amber-600 dark:text-amber-400 font-semibold"
                : "text-popover-foreground hover:bg-accent hover:text-accent-foreground"
            )}
            onClick={() => {
              if (action.panel) {
                if (isActive) {
                  setActionPanel(null)
                } else {
                  cancelRunningPluginAction()
                  setMenu((prev) =>
                    prev ? { ...prev, pluginAction: null } : prev
                  )
                  setActionPanel(action.id)
                }
              } else {
                action.onActivate?.({
                  selection: menu!.selection,
                  openPanel: () => setActionPanel(action.id),
                  closeMenu,
                  backToMenu: () => setActionPanel(null),
                })
              }
            }}
            title={action.label}
          >
            {action.icon}
            <span className="shrink-0 whitespace-nowrap">{action.label}</span>
          </button>
        ),
      })
    }

    return pills.map((pill, idx) => (
      <Fragment key={pill.key}>
        {idx > 0 ? (
          <span className="h-3 w-px shrink-0 bg-border/60 mx-0.5" aria-hidden />
        ) : null}
        {pill.node}
      </Fragment>
    ))
  }

  return (
    <PointerContext.Provider value={value}>
      {children}
      {menu ? (
        <div
          ref={menuRef}
          tabIndex={menu.takeFocus ? -1 : undefined}
          data-dock={dockEdge ?? undefined}
          className={cn(
            "fixed z-[85] outline-none flex flex-col items-center gap-0 max-w-[calc(100vw-24px)] select-none animate-in fade-in-0 zoom-in-95 duration-100",
            // 让开标题栏 / 状态栏、安全区与软键盘（--vv-* 见 use-visual-viewport-insets）
            dockEdge && "inset-x-0 mx-auto w-fit",
            dockEdge === "top" &&
              "top-[calc(var(--vv-top,0px)+env(safe-area-inset-top)+var(--spacing)*12)]",
            dockEdge === "bottom" &&
              "bottom-[calc(var(--vv-gap,0px)+env(safe-area-inset-bottom)+var(--spacing)*11)]"
          )}
          style={
            dockEdge
              ? undefined
              : { left: effectivePos?.left ?? 0, top: effectivePos?.top ?? 0 }
          }
          onMouseDown={(e) => {
            if (
              (e.target as HTMLElement)?.closest(
                ".select-text, input, textarea, [contenteditable='true']"
              )
            ) {
              return
            }
            e.preventDefault()
          }}
        >
          {/* 上方：始终保持完整的独立胶囊菜单栏（rounded-full） */}
          <div
            role="toolbar"
            aria-label="Selection Actions"
            className="flex flex-nowrap shrink-0 items-center gap-0.5 whitespace-nowrap rounded-full border border-border/80 bg-popover/95 backdrop-blur-xl px-1.5 py-1 text-popover-foreground shadow-xl ring-1 ring-black/5 dark:ring-white/10 select-none max-w-full overflow-x-auto z-10"
          >
            {renderToolbarPills()}
          </div>

          {/* 下方：中垂线对齐、无缝紧随胶囊下方的方形内容面板（rounded-xl） */}
          {isPanelOpen ? (
            <div
              role="region"
              aria-label="Selection Actions and Details"
              className="flex flex-col shrink-0 rounded-xl border border-border/80 bg-popover/95 backdrop-blur-xl text-popover-foreground shadow-2xl ring-1 ring-black/5 dark:ring-white/10 select-none max-w-full overflow-hidden -mt-px"
            >
              {menu.pluginAction ? (
                <SelectionActionPanel
                  state={menu.pluginAction.state}
                  hasSettings={menu.pluginAction.hasSettings}
                  onCopy={handleCopyPluginActionResult}
                  onRunFooterAction={handleRunPluginFooterAction}
                  onOpenSettings={handleOpenPluginActionSettings}
                />
              ) : activeAction && activeAction.panel ? (
                <PanelBody
                  PanelComponent={activeAction.panel}
                  selection={menu.selection}
                  actionId={activeAction.id}
                  setActionPanel={setActionPanel}
                  closeMenu={closeMenu}
                />
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}
    </PointerContext.Provider>
  )
}

export function usePointer(): PointerContextValue {
  const value = useContext(PointerContext)
  if (!value) {
    throw new Error("usePointer must be used inside PointerProvider")
  }
  return value
}

export function useOptionalPointer(): PointerContextValue | null {
  return useContext(PointerContext)
}
