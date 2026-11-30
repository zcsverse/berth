// 图形素材库（.excalidrawlib）：支持离线（未打开画板）和在线（已打开画板）统一管理。
// 功能：搜索过滤、命名收藏选中图形、内联重命名、拖入/选择导入 .excalidrawlib、自定义名称导出、推荐包与官方目录、分页与缩略图缓存。
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { createLruCache, createRenderQueue } from "./render-queue.js"
import { renderThumbnail } from "./scene-renderer.js"

const SHAPE_LIBRARY_KEY = "shape-library"
const PAGE_SIZE = 24
const shapeThumbCache = createLruCache(160)
const shapeRenderQueue = createRenderQueue(2)

const RECOMMENDED_PACKS = [
  [
    "youritjang/software-architecture.excalidrawlib",
    "软件架构",
    "Software Architecture",
    "Youri Tjang",
    "服务、数据库、缓存、事件总线等",
    "Services, databases, caches, event buses",
  ],
  [
    "pgilfernandez/basic-shapes.excalidrawlib",
    "基础图形",
    "Basic shapes",
    "Pablo Gil Fernández",
    "通用几何组件",
    "General-purpose geometry",
  ],
  [
    "BjoernKW/UML-ER-library.excalidrawlib",
    "UML 与实体关系",
    "UML & ER Diagrams",
    "BjoernKW",
    "类图与实体关系图常用符号",
    "Class & ER diagram symbols",
  ],
]

const randomId = () => [...crypto.getRandomValues(new Uint32Array(4))].join("-")

function parseOfflineLibrary(content, { published = false, name } = {}) {
  const data = JSON.parse(String(content ?? ""))
  if (data?.type !== "excalidrawlib" || !Array.isArray(data.libraryItems)) {
    throw new Error(
      "不是有效的 .excalidrawlib 文件 / Invalid .excalidrawlib file"
    )
  }
  return data.libraryItems
    .filter(
      (item) => item && Array.isArray(item.elements) && item.elements.length
    )
    .map((item, idx) => {
      if (
        item.elements.some((el) =>
          ["image", "embeddable", "iframe"].includes(el?.type)
        )
      ) {
        throw new Error(
          berth.ui.locale.startsWith("zh")
            ? "图形素材不支持图片或嵌入块，请将图片放入「参考图」。"
            : "Shape library does not support images/embeds. Add images to References instead."
        )
      }
      return {
        ...item,
        id: randomId(),
        created: item.created ?? Date.now(),
        status: published ? "published" : (item.status ?? "unpublished"),
        name:
          item.name ||
          (typeof name === "string" && name.trim()
            ? `${name.trim()} ${idx + 1}`
            : undefined),
      }
    })
}

/** 带并发限流与内存缓存的图形素材缩略图。 */
function ShapeThumb({ item, editorPath }) {
  const cacheKey = `${item.id}:${item.count ?? item.elements?.length ?? 0}`
  const cachedSrc = shapeThumbCache.get(cacheKey) ?? null
  const [loaded, setLoaded] = useState(null)
  const nodeRef = useRef(null)
  const src = cachedSrc ?? (loaded?.key === cacheKey ? loaded.src : null)

  useEffect(() => {
    if (cachedSrc) return
    const el = nodeRef.current
    if (!el) return
    let live = true
    let queued = null

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return
        observer.disconnect()
        queued = shapeRenderQueue.enqueue(async () => {
          if (Array.isArray(item.elements)) {
            return renderThumbnail({ elements: item.elements, theme: "light" })
          }
          if (editorPath) {
            return berth.editor.request(editorPath, "library.render", {
              id: item.id,
            })
          }
          return null
        })
        queued.promise
          .then((url) => {
            if (url) shapeThumbCache.set(cacheKey, url)
            if (live && url) setLoaded({ key: cacheKey, src: url })
          })
          .catch(() => {})
      },
      { rootMargin: "120px" }
    )
    observer.observe(el)
    return () => {
      live = false
      observer.disconnect()
      queued?.cancel()
    }
  }, [cachedSrc, cacheKey, editorPath, item.elements, item.id])

  return (
    <div ref={nodeRef} className="berth-thumb">
      {src ? (
        <img src={src} alt="" decoding="async" />
      ) : (
        <span className="berth-thumb-placeholder" aria-hidden="true">
          ◇
        </span>
      )}
    </div>
  )
}

export function LibraryPanel({
  editorPath = null,
  selected = 0,
  libraryRevision = 0,
  librarySaving = false,
  libraryError = null,
}) {
  const zh = berth.ui.locale.startsWith("zh")
  const t = (cn, en) => (zh ? cn : en)
  const hasEditor = Boolean(editorPath)

  const [items, setItems] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const [search, setSearch] = useState("")
  const [limit, setLimit] = useState(PAGE_SIZE)
  const [removing, setRemoving] = useState(null)
  const [picked, setPicked] = useState(() => new Set())

  // 收藏命名输入
  const [savingName, setSavingName] = useState("")
  const [showSaveForm, setShowSaveForm] = useState(false)
  // 重命名状态
  const [renaming, setRenaming] = useState(null)
  // 导出命名输入
  const [exportName, setExportName] = useState("")
  const [showExportForm, setShowExportForm] = useState(false)
  // 官方公开素材库与推荐包
  const [publicOpen, setPublicOpen] = useState(false)
  const [catalog, setCatalog] = useState(null)
  const [publicQuery, setPublicQuery] = useState("")
  const [publicLimit, setPublicLimit] = useState(32)
  const [addedPacks, setAddedPacks] = useState(() => new Set())

  const fileInput = useRef(null)
  const running = useRef(false)

  const callEditor = useCallback(
    (method, input) =>
      berth.editor.request(editorPath, `library.${method}`, input),
    [editorPath]
  )

  /** 统一读取素材：有活跃画板走编辑器内存，无画板直接读插件 storage。 */
  const fetchItems = useCallback(async () => {
    if (hasEditor) {
      return callEditor("list")
    }
    const stored = await berth.storage.get(SHAPE_LIBRARY_KEY)
    const raw = Array.isArray(stored?.libraryItems) ? stored.libraryItems : []
    return raw.map((item) => ({
      id: item.id,
      name: item.name,
      status: item.status,
      count: item.elements?.length ?? 0,
      elements: item.elements,
    }))
  }, [hasEditor, callEditor])

  const loadItems = useCallback(async () => {
    const list = await fetchItems()
    setItems(list)
    return list
  }, [fetchItems])

  useEffect(() => {
    let cancelled = false
    void fetchItems()
      .then((list) => {
        if (!cancelled) {
          setItems(list)
          setError(null)
        }
      })
      .catch((e) => {
        if (!cancelled) setError(e.message)
      })
    return () => {
      cancelled = true
    }
  }, [fetchItems, libraryRevision])

  useEffect(() => {
    let live = true
    berth.storage
      .get("recommended-shape-packs")
      .then((saved) => {
        if (live && Array.isArray(saved)) setAddedPacks(new Set(saved))
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [])

  const run = useCallback(async (action) => {
    if (running.current) return
    running.current = true
    setBusy(true)
    try {
      await action()
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
    running.current = false
    setBusy(false)
  }, [])

  /** 统一导入 .excalidrawlib 文本（在线走编辑器，离线直接写 storage）。 */
  const importContent = useCallback(
    async (content, opts = {}) => {
      if (hasEditor) {
        await callEditor("import", { content, ...opts })
      } else {
        const stored = (await berth.storage.get(SHAPE_LIBRARY_KEY)) ?? {}
        const existing = Array.isArray(stored.libraryItems)
          ? stored.libraryItems
          : []
        const incoming = parseOfflineLibrary(content, opts)
        await berth.storage.set(SHAPE_LIBRARY_KEY, {
          ...stored,
          libraryItems: [...incoming, ...existing],
        })
      }
      await loadItems()
    },
    [hasEditor, callEditor, loadItems]
  )

  // 支持从文件树直接拖入 .excalidrawlib 文件导入！
  useEffect(() => {
    return berth.ui.context.onDrop?.((drop) => {
      if (drop.kind !== "file" || !/\.excalidrawlib$/i.test(drop.path)) return
      void run(async () => {
        const content = await berth.files.readText(drop.path)
        const base = drop.name.replace(/\.excalidrawlib$/i, "")
        await importContent(content, { name: base })
        await berth.ui.notify(
          t(`已导入素材库：${base}`, `Imported library: ${base}`)
        )
      })
    })
  }, [importContent, run, zh])

  const chosenIds = useMemo(
    () =>
      items?.filter((item) => picked.has(item.id)).map((item) => item.id) ?? [],
    [items, picked]
  )

  const filteredItems = useMemo(() => {
    if (!items) return []
    const q = search.trim().toLowerCase()
    if (!q) return items
    return items.filter((item, index) => {
      const text =
        `${item.name ?? ""} ${t(`素材 ${index + 1}`, `Item ${index + 1}`)}`.toLowerCase()
      return text.includes(q)
    })
  }, [items, search, zh])

  const publicMatches = useMemo(() => {
    if (!catalog) return []
    const q = publicQuery.trim().toLowerCase()
    if (!q) return catalog
    return catalog.filter((item) =>
      `${item.name} ${item.description} ${item.authors}`
        .toLowerCase()
        .includes(q)
    )
  }, [catalog, publicQuery])

  const saveSelection = () =>
    run(async () => {
      await callEditor("add", { name: savingName.trim() || undefined })
      setSavingName("")
      setShowSaveForm(false)
      await loadItems()
      await berth.ui.notify(t("已收藏到图形素材库", "Saved to shape library"))
    })

  const commitRename = () =>
    run(async () => {
      if (!renaming) return
      const nextName = renaming.name.trim()
      if (hasEditor) {
        await callEditor("rename", { id: renaming.id, name: nextName })
      } else {
        const stored = (await berth.storage.get(SHAPE_LIBRARY_KEY)) ?? {}
        const existing = Array.isArray(stored.libraryItems)
          ? stored.libraryItems
          : []
        await berth.storage.set(SHAPE_LIBRARY_KEY, {
          ...stored,
          libraryItems: existing.map((entry) =>
            entry.id === renaming.id
              ? { ...entry, name: nextName || undefined }
              : entry
          ),
        })
      }
      setRenaming(null)
      await loadItems()
    })

  const removeIds = (ids) =>
    run(async () => {
      if (hasEditor) {
        await callEditor("remove", { ids })
      } else {
        const stored = (await berth.storage.get(SHAPE_LIBRARY_KEY)) ?? {}
        const existing = Array.isArray(stored.libraryItems)
          ? stored.libraryItems
          : []
        const dropSet = new Set(ids)
        await berth.storage.set(SHAPE_LIBRARY_KEY, {
          ...stored,
          libraryItems: existing.filter((entry) => !dropSet.has(entry.id)),
        })
      }
      setRemoving(null)
      setPicked(new Set())
      await loadItems()
    })

  const exportFile = () =>
    run(async () => {
      let content
      if (hasEditor) {
        content = await callEditor(
          "export",
          chosenIds.length ? { ids: chosenIds } : undefined
        )
      } else {
        const stored = (await berth.storage.get(SHAPE_LIBRARY_KEY)) ?? {}
        const existing = Array.isArray(stored.libraryItems)
          ? stored.libraryItems
          : []
        const selectedItems = chosenIds.length
          ? existing.filter((entry) => chosenIds.includes(entry.id))
          : existing
        content = JSON.stringify(
          { type: "excalidrawlib", version: 2, libraryItems: selectedItems },
          null,
          2
        )
      }
      const { path } = await berth.scripts.run("private/library.js", {
        action: "exportShapes",
        content,
        name: exportName.trim() || undefined,
      })
      setExportName("")
      setShowExportForm(false)
      await berth.ui.notify(
        t(`素材库已导出到 ${path}`, `Library exported to ${path}`)
      )
    })

  const addRecommendedPack = (source, label) =>
    run(async () => {
      const { content } = await berth.scripts.run("private/library.js", {
        action: "publicLibrary",
        source,
      })
      await importContent(content, { published: true, name: label })
      const next = new Set([...addedPacks, source])
      setAddedPacks(next)
      await berth.storage.set("recommended-shape-packs", [...next])
      await berth.ui.notify(t(`已导入：${label}`, `Imported: ${label}`))
    })

  const browsePublic = () => {
    setPublicOpen(true)
    if (!catalog) {
      void run(async () =>
        setCatalog(
          await berth.scripts.run("private/library.js", {
            action: "publicCatalog",
          })
        )
      )
    }
  }

  const addPublicEntry = (entry) =>
    run(async () => {
      const { content } = await berth.scripts.run("private/library.js", {
        action: "publicLibrary",
        source: entry.source,
      })
      await importContent(content, { published: true, name: entry.name })
      setPublicOpen(false)
      await berth.ui.notify(
        t(`已添加素材库：${entry.name}`, `Library added: ${entry.name}`)
      )
    })

  const label = (item, index) =>
    item.name ||
    (zh
      ? `素材 ${index + 1}（${item.count} 个元素）`
      : `Item ${index + 1} (${item.count} elements)`)

  const visibleItems = filteredItems.slice(0, limit)

  return (
    <section
      className="berth-panel shape-panel"
      aria-label={t("图形素材库", "Shape library")}
    >
      <div className="shape-status-bar">
        <span className="berth-muted">
          {hasEditor
            ? t(`插入目标：${editorPath}`, `Target: ${editorPath}`)
            : t(
                "未打开画板：可预览、导入、重命名和管理；打开画板后点一下即可插入。",
                "No drawing open: preview, import, rename & organize here; open a drawing to insert."
              )}
        </span>
      </div>

      {/* 核心保存与导入导出工具条 */}
      <div className="berth-actions berth-library-tools">
        {hasEditor ? (
          <button
            className="berth-primary"
            disabled={
              busy || librarySaving || Boolean(libraryError) || !selected
            }
            onClick={() => setShowSaveForm((v) => !v)}
          >
            {selected
              ? t(`收藏选中（${selected}）`, `Save selection (${selected})`)
              : t("先在画板选中图形", "Select shapes first")}
          </button>
        ) : null}
        <button
          disabled={busy || librarySaving || Boolean(libraryError)}
          onClick={() => fileInput.current?.click()}
        >
          {t("导入 .excalidrawlib", "Import")}
        </button>
        <button
          disabled={busy || !items?.length}
          onClick={() => setShowExportForm((v) => !v)}
        >
          {chosenIds.length
            ? t(
                `导出选中（${chosenIds.length}）`,
                `Export (${chosenIds.length})`
              )
            : t("导出到项目", "Export")}
        </button>
        <button disabled={busy} onClick={browsePublic}>
          {t("官方素材库", "Public catalog")}
        </button>
      </div>

      {/* 收藏选中元素命名表单 */}
      {showSaveForm && hasEditor ? (
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault()
            void saveSelection()
          }}
        >
          <input
            type="text"
            autoFocus
            placeholder={t(
              "给这个图形组合起个名字（可选）…",
              "Name this shape (optional)…"
            )}
            value={savingName}
            onChange={(e) => setSavingName(e.target.value)}
          />
          <div className="berth-actions">
            <button
              type="submit"
              className="berth-primary"
              disabled={busy || !selected}
            >
              {t("保存素材", "Save")}
            </button>
            <button type="button" onClick={() => setShowSaveForm(false)}>
              {t("取消", "Cancel")}
            </button>
          </div>
        </form>
      ) : null}

      {/* 导出命名表单 */}
      {showExportForm ? (
        <form
          className="inline-form"
          onSubmit={(e) => {
            e.preventDefault()
            void exportFile()
          }}
        >
          <input
            type="text"
            autoFocus
            placeholder={t(
              "导出文件名（默认 library.excalidrawlib）",
              "File name (default: library)"
            )}
            value={exportName}
            onChange={(e) => setExportName(e.target.value)}
          />
          <div className="berth-actions">
            <button type="submit" className="berth-primary" disabled={busy}>
              {t("确认导出到 figures/", "Export to figures/")}
            </button>
            <button type="button" onClick={() => setShowExportForm(false)}>
              {t("取消", "Cancel")}
            </button>
          </div>
        </form>
      ) : null}

      <input
        ref={fileInput}
        type="file"
        accept=".excalidrawlib,application/vnd.excalidrawlib+json"
        hidden
        aria-label={t("导入素材库文件", "Import library file")}
        onChange={(e) => {
          const file = e.target.files?.[0]
          e.target.value = ""
          if (!file) return
          void run(async () => {
            const base = file.name.replace(/\.excalidrawlib$/i, "")
            await importContent(await file.text(), { name: base })
            await berth.ui.notify(t(`已导入：${base}`, `Imported: ${base}`))
          })
        }}
      />

      {/* 推荐组件包（折叠，不占首屏空间） */}
      <details className="recommended-shapes">
        <summary>{t("推荐组件包（一键导入）", "Recommended packs")}</summary>
        <ul>
          {RECOMMENDED_PACKS.map(([source, cn, en, author, descZh, descEn]) => {
            const done = addedPacks.has(source)
            return (
              <li key={source}>
                <div>
                  <strong>{t(cn, en)}</strong>
                  <small>
                    {author} · {t(descZh, descEn)}
                  </small>
                </div>
                <button
                  type="button"
                  disabled={busy || done}
                  onClick={() => addRecommendedPack(source, t(cn, en))}
                >
                  {done ? t("已导入", "Imported") : t("导入", "Import")}
                </button>
              </li>
            )
          })}
        </ul>
      </details>

      {/* 官方公开目录抽屉 */}
      {publicOpen ? (
        <section
          className="berth-public-libraries"
          aria-label={t("公开素材库", "Public libraries")}
        >
          <div className="berth-actions">
            <button onClick={() => setPublicOpen(false)}>
              {t("← 返回我的素材", "← Back")}
            </button>
            <button
              disabled={busy}
              onClick={() =>
                run(() => berth.ui.openUrl("https://libraries.excalidraw.com/"))
              }
            >
              {t("打开官网", "Website")}
            </button>
          </div>
          <input
            type="search"
            placeholder={t(
              "搜索名称、说明、作者…",
              "Search name, description, author…"
            )}
            value={publicQuery}
            onChange={(e) => {
              setPublicQuery(e.target.value)
              setPublicLimit(32)
            }}
          />
          {catalog ? (
            <>
              <p className="berth-muted">
                {t(
                  `官方目录 · ${publicMatches.length} 个素材库`,
                  `Catalog · ${publicMatches.length} libraries`
                )}
              </p>
              <ul className="berth-public-list">
                {publicMatches.slice(0, publicLimit).map((entry) => (
                  <li key={entry.id}>
                    <strong>{entry.name}</strong>
                    <p>{entry.description}</p>
                    <p className="berth-muted">{entry.authors}</p>
                    <button
                      disabled={busy || librarySaving || Boolean(libraryError)}
                      onClick={() => addPublicEntry(entry)}
                    >
                      {t("添加到素材库", "Add to library")}
                    </button>
                  </li>
                ))}
              </ul>
              {publicMatches.length > publicLimit ? (
                <button onClick={() => setPublicLimit((n) => n + 32)}>
                  {t("显示更多", "Show more")}
                </button>
              ) : null}
            </>
          ) : busy ? (
            <p role="status">
              {t("正在加载官方素材目录…", "Loading catalog…")}
            </p>
          ) : (
            <button onClick={browsePublic}>{t("重试加载", "Retry")}</button>
          )}
        </section>
      ) : null}

      {librarySaving ? (
        <p className="berth-muted" role="status">
          {t("正在保存素材库…", "Saving library…")}
        </p>
      ) : null}
      {libraryError ? (
        <div role="alert" className="berth-error-text">
          {t("素材库读写失败：", "Library error: ")}
          {libraryError}
          {hasEditor ? (
            <button
              disabled={busy}
              onClick={() => run(() => callEditor("retry"))}
            >
              {t("重试", "Retry")}
            </button>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <p className="berth-error-text" role="alert">
          {error}
        </p>
      ) : null}

      {/* 本地搜索 + 批量操作 */}
      {items?.length ? (
        <>
          <input
            type="search"
            className="search"
            placeholder={t(
              `搜索 ${items.length} 个图形素材…`,
              `Search ${items.length} shapes…`
            )}
            value={search}
            onChange={(e) => {
              setSearch(e.target.value)
              setLimit(PAGE_SIZE)
            }}
          />
          <div className="berth-library-selection">
            <label>
              <input
                type="checkbox"
                checked={chosenIds.length === items.length}
                ref={(node) => {
                  if (node) {
                    node.indeterminate =
                      chosenIds.length > 0 && chosenIds.length < items.length
                  }
                }}
                onChange={(e) =>
                  setPicked(
                    e.target.checked
                      ? new Set(items.map((item) => item.id))
                      : new Set()
                  )
                }
              />
              {t(`已选 ${chosenIds.length} 项`, `${chosenIds.length} selected`)}
            </label>
            {chosenIds.length ? (
              <div className="berth-actions">
                {hasEditor ? (
                  <button
                    disabled={busy}
                    onClick={() =>
                      run(() => callEditor("insert", { ids: chosenIds }))
                    }
                  >
                    {t("插入选中", "Insert")}
                  </button>
                ) : null}
                <button
                  disabled={busy || librarySaving || Boolean(libraryError)}
                  onClick={() => setRemoving(chosenIds)}
                >
                  {t("移除选中", "Remove")}
                </button>
              </div>
            ) : null}
          </div>
        </>
      ) : items ? (
        <p className="berth-muted">
          {t(
            "还没有图形素材。选中画板图形后点上方「收藏」，或直接把 .excalidrawlib 拖进来 / 点「导入」。",
            "No shapes yet. Select elements on a canvas to save, or import/drag an .excalidrawlib file."
          )}
        </p>
      ) : null}

      {removing ? (
        <div className="berth-pending" role="alert">
          <p>
            {t(
              `确认移除 ${removing.length} 项素材？不会影响已画好的画板。`,
              `Remove ${removing.length} items? Existing drawings are unaffected.`
            )}
          </p>
          <div className="berth-actions">
            <button
              className="berth-primary"
              disabled={busy}
              onClick={() => removeIds(removing)}
            >
              {t("确认移除", "Confirm")}
            </button>
            <button onClick={() => setRemoving(null)}>
              {t("取消", "Cancel")}
            </button>
          </div>
        </div>
      ) : null}

      {/* 图形网格 */}
      <ul className="berth-shapes">
        {visibleItems.map((item, index) => {
          const isRenaming = renaming?.id === item.id
          return (
            <li key={item.id} className={picked.has(item.id) ? "picked" : ""}>
              <div className="berth-shape-top">
                <label className="berth-shape-check">
                  <input
                    type="checkbox"
                    checked={picked.has(item.id)}
                    onChange={(e) =>
                      setPicked((current) => {
                        const next = new Set(current)
                        if (e.target.checked) next.add(item.id)
                        else next.delete(item.id)
                        return next
                      })
                    }
                  />
                  <span>
                    {item.status === "published"
                      ? t("公开", "Public")
                      : t("个人", "Mine")}
                  </span>
                </label>
                <div className="shape-mini-actions">
                  <button
                    type="button"
                    className="berth-quiet"
                    title={t("重命名", "Rename")}
                    disabled={busy}
                    onClick={() =>
                      setRenaming({ id: item.id, name: item.name ?? "" })
                    }
                  >
                    ✎
                  </button>
                  <button
                    type="button"
                    className="berth-quiet"
                    title={t("移除", "Remove")}
                    disabled={busy}
                    onClick={() => setRemoving([item.id])}
                  >
                    ✕
                  </button>
                </div>
              </div>

              <button
                type="button"
                className="berth-shape-insert"
                disabled={busy || !hasEditor}
                title={
                  hasEditor
                    ? t("点击插入当前画板", "Click to insert into drawing")
                    : t("请先打开一张 Excalidraw 画板", "Open a drawing first")
                }
                onClick={() =>
                  hasEditor && run(() => callEditor("insert", { id: item.id }))
                }
              >
                <ShapeThumb item={item} editorPath={editorPath} />
                {!isRenaming ? (
                  <span className="shape-label">{label(item, index)}</span>
                ) : null}
              </button>

              {isRenaming ? (
                <form
                  className="rename-inline"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void commitRename()
                  }}
                >
                  <input
                    type="text"
                    autoFocus
                    value={renaming.name}
                    placeholder={t("输入名称…", "Name…")}
                    onChange={(e) =>
                      setRenaming({ ...renaming, name: e.target.value })
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Escape") setRenaming(null)
                    }}
                  />
                  <button
                    type="submit"
                    className="berth-primary"
                    disabled={busy}
                  >
                    ✓
                  </button>
                </form>
              ) : null}
            </li>
          )
        })}
      </ul>

      {filteredItems.length > limit ? (
        <button
          type="button"
          className="load-more-btn"
          onClick={() => setLimit((n) => n + PAGE_SIZE)}
        >
          {t(
            `显示更多（还有 ${filteredItems.length - limit} 项）`,
            `Show more (${filteredItems.length - limit} remaining)`
          )}
        </button>
      ) : null}
    </section>
  )
}
