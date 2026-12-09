// Excalidraw 画板（Berth 插件页面）：`.excalidraw` / Obsidian `.excalidraw.md` 的编辑与 Markdown 嵌入渲染。
// 读写、自动保存、Ctrl+S、外部修改都归宿主；这里只把场景与文件文本互转（docs/plugin-architecture.md §4.2）。
/// <reference path="../../berth-plugin.d.ts" />
import "./asset-path.js"
import "@excalidraw/excalidraw/index.css"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import {
  convertToExcalidrawElements,
  Excalidraw,
  DefaultSidebar,
  useHandleLibrary,
  loadLibraryFromBlob,
  serializeLibraryAsJSON,
  exportToBlob,
  exportToSvg,
  getSceneVersion,
  restore,
  serializeAsJSON,
  viewportCoordsToSceneCoords,
} from "@excalidraw/excalidraw"
import { parseExcalidrawFile, serializeExcalidrawFile } from "./format.js"
import {
  SHAPE_LIBRARY_KEY,
  selectedLibraryElements,
  insertLibraryItems,
  pickLibraryItems,
} from "./shape-library.js"
import { describeSelection } from "./history-panel.jsx"
import {
  VIEWPORT_STORAGE_KEY,
  applySavedViewport,
  normalizeViewport,
  sameViewport,
  updateViewportMap,
} from "./viewport.js"

const SAVE_DEBOUNCE_MS = 300
const VIEWPORT_SAVE_DEBOUNCE_MS = 400

const MIME_BY_EXT = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  svg: "image/svg+xml",
  webp: "image/webp",
  bmp: "image/bmp",
}

const dirname = (path) =>
  path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""
const join = (dir, path) => (dir ? `${dir}/${path}` : path)

/** Obsidian `## Embedded Files` 引用的库内图片：相对画板所在目录，找不到再相对根。 */
async function loadEmbeddedFiles(path, embeddedFiles) {
  const dir = dirname(path)
  const loaded = await Promise.all(
    Object.entries(embeddedFiles).map(async ([id, target]) => {
      const mimeType =
        MIME_BY_EXT[target.split(".").pop()?.toLowerCase() ?? ""] ?? "image/png"
      for (const candidate of new Set([join(dir, target), target])) {
        try {
          const base64 = await berth.files.readBase64(candidate)
          return {
            id,
            mimeType,
            dataURL: `data:${mimeType};base64,${base64}`,
            created: Date.now(),
          }
        } catch {
          // 换下一个位置
        }
      }
      return null
    })
  )
  return loaded.filter(Boolean)
}

function parse(path, text) {
  try {
    return { ok: true, ...parseExcalidrawFile(path, text) }
  } catch {
    return { ok: false }
  }
}

const libraryItemId = () =>
  [...crypto.getRandomValues(new Uint32Array(4))].join("-")
function assertLibraryElements(elements) {
  if (
    elements.some((element) =>
      ["image", "embeddable", "iframe"].includes(element.type)
    )
  )
    throw new Error(
      berth.ui.locale.startsWith("zh")
        ? "素材库不支持图片和嵌入内容，请将图片加入图库。"
        : "The library does not support images or embeds. Add images to the gallery instead."
    )
}

/** `historyPath`：画板绝对路径，改图记录按它存；不在项目里为 null。 */
function Editor({
  context,
  initialContent,
  initialTheme,
  historyPath,
  initialViewport,
}) {
  const [theme, setTheme] = useState(initialTheme)
  useEffect(() => berth.ui.onTheme(setTheme), [])
  const [api, setApi] = useState(null)
  const viewportKey = historyPath ?? context.path
  const viewportRef = useRef(normalizeViewport(initialViewport))
  const viewportTimer = useRef(undefined)
  const persistViewport = useCallback(
    (nextViewport) => {
      if (!viewportKey || !nextViewport) return
      void berth.storage
        .get(VIEWPORT_STORAGE_KEY)
        .catch(() => null)
        .then((stored) =>
          berth.storage.set(
            VIEWPORT_STORAGE_KEY,
            updateViewportMap(stored, viewportKey, nextViewport)
          )
        )
        .catch(() => {})
    },
    [viewportKey]
  )
  const scheduleViewportSave = useCallback(
    (nextViewport) => {
      clearTimeout(viewportTimer.current)
      viewportTimer.current = setTimeout(() => {
        viewportTimer.current = undefined
        persistViewport(nextViewport)
      }, VIEWPORT_SAVE_DEBOUNCE_MS)
    },
    [persistViewport]
  )
  useEffect(
    () => () => {
      if (viewportTimer.current !== undefined) {
        clearTimeout(viewportTimer.current)
        viewportTimer.current = undefined
        persistViewport(viewportRef.current)
      }
    },
    [persistViewport]
  )
  const library = useRef({
    items: [],
    revision: 0,
    saving: false,
    error: null,
    loaded: false,
  })
  const libraryAdapter = useMemo(
    () => ({
      load: async ({ source } = { source: "load" }) => {
        if (source === "load") library.current.loaded = false
        try {
          const data = await berth.storage.get(SHAPE_LIBRARY_KEY)
          if (data && !Array.isArray(data.libraryItems))
            throw new Error(
              "Invalid stored shape library; existing data was not changed"
            )
          library.current.loaded = true
          return data ?? null
        } catch (error) {
          library.current.error = error.message
          context.notify()
          if (source === "save") throw error
          return null
        }
      },
      save: async (data) => {
        library.current.saving = true
        context.notify()
        try {
          await berth.storage.set(SHAPE_LIBRARY_KEY, data)
          library.current.error = null
        } catch (error) {
          library.current.error = error.message
          throw error
        } finally {
          library.current.saving = false
          context.notify()
        }
      },
    }),
    [context]
  )
  useHandleLibrary({ excalidrawAPI: api, adapter: libraryAdapter })
  // 文件当前文本（自己交出的或外部改写的），写回 `.excalidraw.md` 时据此保留外壳
  const written = useRef(initialContent)
  // 外部改写 → 换代重建画板；自己交出的不重建，保留撤销历史
  const [generation, setGeneration] = useState(0)
  const [content, setContent] = useState(initialContent)
  // onChange 每帧都触发：只比元素版本号与图片 id，没变就跳过；首次回调只记基线
  const lastVersion = useRef(null)
  // 真有改动时，序列化 + 压缩攒到停手后再做，拖动中不碰
  const pending = useRef(null)
  const timer = useRef(undefined)
  const flush = useCallback(() => {
    clearTimeout(timer.current)
    const run = pending.current
    pending.current = null
    run?.()
  }, [])
  useEffect(() => context.onFlush(flush), [context, flush])
  /** 交出攒着的改动，返回文件当前文本（改图面板存档用）。 */
  const flushed = useCallback(() => {
    flush()
    return written.current
  }, [flush])
  /** 整份换成 `next` 并重建画板。 */
  const reload = (next) => {
    written.current = next
    clearTimeout(timer.current)
    pending.current = null
    lastVersion.current = null
    setContent(next)
    setGeneration((value) => value + 1)
  }
  // 改图记录变了（外部改写、Agent 经 history.js 写入）→ 面板重读
  const [revision, setRevision] = useState(0)
  // 空间图库索引同步：打开或保存画板时 O(1) 登记该条并增量刷新单张静态缩略图（已封存画板自动跳过）
  const galleryTimer = useRef(undefined)
  const galleryRevision = useRef(0)
  const syncGallery = useCallback(
    async (sceneText) => {
      if (!historyPath || context.readOnly) return
      try {
        const thumbSrc = await renderEmbed({
          path: context.path,
          content: sceneText,
          theme: "light",
        }).catch(() => null)
        await berth.scripts.run("private/gallery.js", {
          action: "register",
          relative: context.path,
          thumbSrc: thumbSrc || undefined,
        })
        galleryRevision.current++
        context.notify()
      } catch {
        // 索引同步不阻塞画板编辑
      }
    },
    [context, historyPath]
  )
  const scheduleGallerySync = useCallback(
    (sceneText) => {
      if (!historyPath || context.readOnly) return
      clearTimeout(galleryTimer.current)
      galleryTimer.current = setTimeout(() => {
        void syncGallery(sceneText)
      }, 1200)
    },
    [historyPath, context.readOnly, syncGallery]
  )
  useEffect(() => {
    void syncGallery(initialContent)
    return () => clearTimeout(galleryTimer.current)
  }, [initialContent, syncGallery])
  useEffect(
    () =>
      context.onExternalChange((next) => {
        if (next === written.current) return
        reload(next)
        if (!historyPath) return
        scheduleGallerySync(next)
        // Agent 绕过 history.js 直接写画板时也留一版；经 apply 写入的内容已在记录里，不重复记
        void berth.scripts
          .run("private/history.js", {
            action: "snapshot",
            path: historyPath,
            content: next,
            by: "external",
          })
          .catch(() => {})
          .then(() => setRevision((value) => value + 1))
      }),
    [context, historyPath, scheduleGallerySync]
  )

  // 侧栏只发语义请求；场景、选区、最新手改与恢复仍由这个画板拥有。
  useEffect(() => {
    const off = context.onRequest(async (method, input) => {
      if (context.readOnly || !api) throw new Error("Editor is not ready")
      if (method === "state")
        return {
          path: historyPath,
          selected: describeSelection(api).length,
          revision,
          galleryRevision: galleryRevision.current,
          libraryRevision: library.current.revision,
          librarySaving: library.current.saving,
          libraryError: library.current.error,
        }
      if (method.startsWith("library.")) {
        if (method === "library.retry") {
          if (!library.current.loaded) {
            const data = await libraryAdapter.load({ source: "save" })
            library.current.error = null
            await api.updateLibrary({ libraryItems: data?.libraryItems ?? [] })
          } else
            await libraryAdapter.save({ libraryItems: library.current.items })
          return null
        }
        if (!library.current.loaded)
          throw new Error(
            berth.ui.locale.startsWith("zh")
              ? "素材库尚未载入，暂不能修改。"
              : "Library has not loaded; changes are disabled."
          )
        if (
          library.current.error &&
          !["library.list", "library.render", "library.export"].includes(method)
        )
          throw new Error(
            berth.ui.locale.startsWith("zh")
              ? "素材库尚未保存，请先重试保存或导出备份。"
              : "The library is not saved. Retry saving or export a backup first."
          )
        const items = library.current.items
        if (method === "library.list")
          return items.map(({ id, name, status, elements }) => ({
            id,
            name,
            status,
            count: elements.length,
          }))
        if (method === "library.export")
          return serializeLibraryAsJSON(
            input?.ids ? pickLibraryItems(items, input.ids) : items
          )
        if (method === "library.import") {
          const imported = await loadLibraryFromBlob(new Blob([input.content]))
          for (const item of imported) assertLibraryElements(item.elements)
          // 库条目 ID 仅供管理；换新 ID，避免不同版本素材共用 ID，元素 ID 仍交给原生合并去重。
          await api.updateLibrary({
            libraryItems: imported.map((item, index) => ({
              ...item,
              id: libraryItemId(),
              status: input.published ? "published" : item.status,
              name:
                item.name ||
                (typeof input.name === "string"
                  ? `${input.name} ${index + 1}`
                  : undefined),
            })),
            merge: true,
          })
          return null
        }
        if (method === "library.add") {
          const elements = selectedLibraryElements(api)
          if (!elements.length)
            throw new Error(
              berth.ui.locale.startsWith("zh")
                ? "请先选中要收藏的元素。"
                : "Select elements to save first."
            )
          assertLibraryElements(elements)
          const customName =
            typeof input?.name === "string" && input.name.trim()
              ? input.name.trim()
              : undefined
          await api.updateLibrary({
            libraryItems: [
              {
                id: libraryItemId(),
                status: "unpublished",
                created: Date.now(),
                name: customName,
                elements: structuredClone(elements),
              },
            ],
            merge: true,
          })
          return null
        }
        if (method === "library.rename") {
          const id = typeof input?.id === "string" ? input.id : ""
          const name = typeof input?.name === "string" ? input.name.trim() : ""
          if (!id || !items.some((entry) => entry.id === id))
            throw new Error("Library item not found")
          await api.updateLibrary({
            libraryItems: items.map((entry) =>
              entry.id === id ? { ...entry, name: name || undefined } : entry
            ),
          })
          return null
        }
        if (method === "library.remove" || method === "library.insert") {
          const chosen = pickLibraryItems(items, input?.ids ?? [input?.id])
          if (method === "library.insert")
            return insertLibraryItems(api, chosen)
          const removed = new Set(chosen.map((item) => item.id))
          await api.updateLibrary({
            libraryItems: items.filter((item) => !removed.has(item.id)),
          })
          return null
        }
        const item = items.find((item) => item.id === input?.id)
        if (!item) throw new Error("Library item not found")
        if (method === "library.render")
          return renderEmbed({
            path: "library.excalidraw",
            content: JSON.stringify({
              type: "excalidraw",
              elements: item.elements,
            }),
            theme,
          })
      }
      if (method === "snapshot")
        return { content: flushed(), selection: describeSelection(api) }
      if (method === "render")
        return renderEmbed({
          path: context.path,
          content: input.content,
          theme,
        })
      if (method === "restore") {
        if (flushed() !== input.expected)
          throw new Error(
            berth.ui.locale.startsWith("zh")
              ? "画板又有新修改，请重新恢复，避免覆盖。"
              : "The drawing changed again. Retry restoring to avoid overwriting edits."
          )
        reload(input.content)
        context.change(input.content)
        setRevision((value) => value + 1)
        return null
      }
      throw new Error(`Unknown drawing request: ${method}`)
    })
    context.notify()
    return off
  }, [api, context, historyPath, revision, theme, flushed, libraryAdapter])

  useEffect(() => {
    if (!api) return
    let last = ""
    return api.onChange((_, state) => {
      const next = Object.keys(state.selectedElementIds)
        .filter((id) => state.selectedElementIds[id])
        .sort()
        .join(",")
      if (next === last) return
      last = next
      context.notify()
    })
  }, [api, context])

  const parsed = useMemo(
    () => parse(context.path, content),
    [context.path, content]
  )
  // generation 变化（外部改写重建）时也带上当前内存里最新的视口，避免缩放重置
  const initialData = useMemo(
    () =>
      parsed.ok ? applySavedViewport(parsed.scene, viewportRef.current) : null,
    [parsed, generation]
  )

  const embeddedFiles = parsed.ok ? parsed.embeddedFiles : null
  useEffect(() => {
    if (!api || !embeddedFiles || !Object.keys(embeddedFiles).length) return
    let cancelled = false
    void loadEmbeddedFiles(context.path, embeddedFiles).then((files) => {
      if (!cancelled && files.length) api.addFiles(files)
    })
    return () => {
      cancelled = true
    }
  }, [api, embeddedFiles, context.path])

  // 从文件树拖入文件：放一个带链接的卡片，根内的链接用 Obsidian 的 `[[相对路径]]`
  useEffect(() => {
    if (!api || context.readOnly) return
    return context.onDrop(({ name, kind, path, x, y }) => {
      if (kind !== "file") return
      const link =
        path.startsWith("/") || /^[a-z]:/i.test(path) ? path : `[[${path}]]`
      const point = viewportCoordsToSceneCoords(
        { clientX: x, clientY: y },
        api.getAppState()
      )
      api.updateScene({
        elements: [
          ...api.getSceneElementsIncludingDeleted(),
          ...convertToExcalidrawElements([
            {
              type: "rectangle",
              x: point.x,
              y: point.y,
              width: Math.max(160, name.length * 11 + 40),
              height: 56,
              roundness: { type: 3 },
              label: { text: name },
              link,
            },
          ]),
        ],
      })
    })
  }, [api, context])

  // 元素链接：网址交给系统浏览器；`[[x]]` / 相对路径按根解析，在 Berth 里打开
  const handleLinkOpen = (element, event) => {
    const link = element.link?.trim()
    if (!link) return
    event.preventDefault()
    if (/^[a-z][a-z0-9+.-]*:/i.test(link)) {
      void berth.ui.openUrl(link).catch(() => {})
      return
    }
    let target = /^\[\[([^\]|#]+)/.exec(link)?.[1]?.trim() ?? link
    // Obsidian 笔记链接省略 `.md`
    if (link.startsWith("[[") && !/\.[^/]+$/.test(target)) target += ".md"
    void berth.files
      .open(target)
      .catch((error) => berth.ui.notify(error.message, "error"))
  }

  if (!parsed.ok) {
    return (
      <div className="berth-error">
        {berth.ui.locale.startsWith("zh")
          ? "不是有效的 Excalidraw 场景文件（JSON 解析失败）。"
          : "This file is not a valid Excalidraw scene (JSON parse failed)."}
      </div>
    )
  }

  const canvas = (
    <Excalidraw
      key={generation}
      excalidrawAPI={setApi}
      initialData={initialData}
      theme={theme}
      langCode={berth.ui.locale}
      viewModeEnabled={context.readOnly}
      onLinkOpen={handleLinkOpen}
      onLibraryChange={(items) => {
        library.current.items = items
        library.current.revision++
        context.notify()
      }}
      onChange={(elements, appState, files) => {
        const nextViewport = normalizeViewport(appState)
        if (nextViewport && !sameViewport(viewportRef.current, nextViewport)) {
          viewportRef.current = nextViewport
          scheduleViewportSave(nextViewport)
        }
        if (context.readOnly) return
        const version = `${getSceneVersion(elements)}:${Object.keys(files).join()}`
        if (version === lastVersion.current) return
        const first = lastVersion.current === null
        lastVersion.current = version
        if (first) return
        pending.current = () => {
          const scene = serializeAsJSON(elements, appState, files, "local")
          const next = serializeExcalidrawFile(
            context.path,
            written.current,
            scene
          )
          if (next === written.current) return
          written.current = next
          context.change(next)
          scheduleGallerySync(next)
        }
        clearTimeout(timer.current)
        timer.current = setTimeout(flush, SAVE_DEBOUNCE_MS)
      }}
    >
      <DefaultSidebar.Trigger style={{ display: "none" }} />
      <DefaultSidebar
        docked={false}
        onDock={false}
        className="berth-native-library-hidden"
      >
        <span />
      </DefaultSidebar>
    </Excalidraw>
  )
  return canvas
}

// ponytail: 按 (主题, 路径, 文本) 缓存渲染结果、不限量；嵌入极多的文档再加 LRU
const svgCache = new Map()

/** blob → base64 data URL（宿主写成图片文件时要 base64）。 */
function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(blob)
  })
}

/**
 * 嵌入：把画板文件渲染成图片 data URL，宿主当图片显示。默认 SVG（字体内联、透明底、跟随主题）；
 * `format: "png"` 给 Agent 看图自检（`berth.editor.render`），白底、浅色、2 倍清晰度。
 */
function renderEmbed({ path, content, theme, format }) {
  const png = format === "png"
  const key = `${png ? "png" : theme}\n${path}\n${content}`
  let result = svgCache.get(key)
  if (!result) {
    result = (async () => {
      const { scene, embeddedFiles } = parseExcalidrawFile(path, content)
      if (!scene) return null
      const data = restore(scene, null, null)
      const files = { ...data.files }
      for (const file of await loadEmbeddedFiles(path, embeddedFiles))
        files[file.id] = file
      if (png) {
        const blob = await exportToBlob({
          elements: data.elements,
          appState: {
            ...data.appState,
            exportBackground: true,
            viewBackgroundColor: "#ffffff",
            exportWithDarkMode: false,
          },
          files,
          mimeType: "image/png",
          exportPadding: 24,
          getDimensions: (width, height) => ({
            width: width * 2,
            height: height * 2,
            scale: 2,
          }),
        })
        return blobToDataUrl(blob)
      }
      const svg = await exportToSvg({
        elements: data.elements,
        appState: {
          ...data.appState,
          exportBackground: false,
          exportWithDarkMode: theme === "dark",
        },
        files,
      })
      return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.outerHTML)}`
    })()
    result.catch(() => svgCache.delete(key))
    svgCache.set(key, result)
  }
  return result
}

void (async () => {
  await berth.ready
  const context = berth.ui.context
  if (context.kind !== "editor") return
  if (context.mode === "embed") {
    context.onRender(renderEmbed)
    return
  }
  // 取最新内容：页面脚本运行前宿主可能已推过外部改写
  const [theme, content, project, savedViewports] = await Promise.all([
    berth.ui.theme(),
    context.load(),
    berth.env.project().catch(() => null),
    berth.storage.get(VIEWPORT_STORAGE_KEY).catch(() => null),
  ])
  const historyPath = project
    ? `${project.root.replace(/\/+$/, "")}/${context.path}`
    : null
  const viewportKey = historyPath ?? context.path
  const initialViewport =
    savedViewports && typeof savedViewports === "object"
      ? (savedViewports[viewportKey] ?? null)
      : null
  createRoot(document.getElementById("root")).render(
    <Editor
      context={context}
      initialContent={content}
      initialTheme={theme}
      historyPath={historyPath}
      initialViewport={initialViewport}
    />
  )
})()
