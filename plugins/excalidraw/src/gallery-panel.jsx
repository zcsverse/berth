// 空间图库面板（零自动扫描，基于空间画板索引 + 状态封存）：
// - 打开只读 1 个轻量 gallery.json，零后台扫描、零轮询；
// - 「进行中」画板仅在打开/保存时 O(1) 增量更新单张缩略图；
// - 「已封存」画板彻底冻结静态缩略图，永不再读盘或重绘，仅保留记录；
// - 源文件被移动或删除时保留记录与静态快照，支持拖入/输入路径重新关联；
// - 存量画板只在用户主动点「导入已有」时手动扫描一次并勾选纳管。
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { copyText } from "./clipboard.js"
import { createLruCache, createRenderQueue } from "./render-queue.js"
import { renderThumbnail } from "./scene-renderer.js"

const GALLERY_API = "private/gallery.js"
const LIBRARY_API = "private/library.js"
const PAGE_SIZE = 24

const memoryThumbs = createLruCache(160)
const galleryRenderQueue = createRenderQueue(2)

/**
 * 静态缩略图展示：
 * - 优先命中 L1 内存 LRU 与 L2 磁盘静态缓存；
 * - 已封存（archived）或源文件缺失（missing）的条目永不读源文件、永不触发重绘；
 * - 进行中条目仅在尚未生成静态快照时按并发上限渲染一次并落盘。
 */
function StaticThumb({ item, onPersistThumb, onMarkMissing }) {
  const cacheKey = `${item.id}:${item.thumbKey ?? "none"}:${item.status === "archived" ? "frozen" : item.updatedAt}`
  const cachedSrc = memoryThumbs.get(cacheKey) ?? null
  const [loaded, setLoaded] = useState(null)
  const [failed, setFailed] = useState(false)
  const nodeRef = useRef(null)
  const src = cachedSrc ?? (loaded?.key === cacheKey ? loaded.src : null)

  useEffect(() => {
    if (cachedSrc) return
    // 已封存且没有历史快照，直接展示静态占位，绝不碰磁盘源文件
    if ((item.status === "archived" || item.missing) && !item.thumbKey) return
    const el = nodeRef.current
    if (!el) return
    let live = true
    let queued = null

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return
        observer.disconnect()
        queued = galleryRenderQueue.enqueue(async () => {
          // 1. 优先读已保存的静态缩略图（毫秒级，不加载 Excalidraw 引擎）
          if (item.thumbKey) {
            try {
              const disk = await berth.scripts.run(GALLERY_API, {
                action: "getThumb",
                key: item.thumbKey,
              })
              if (disk?.src) return disk.src
            } catch {
              // 忽略缓存读取异常
            }
          }
          // 已封存或已缺失条目：只使用冻结快照，绝不回源重绘
          if (item.status === "archived" || item.missing) return null

          // 2. 活跃条目首次补生成静态快照并持久化
          let content
          try {
            content = await berth.files.readText(item.relative)
          } catch {
            onMarkMissing?.(item.id)
            return null
          }
          const rendered = await renderThumbnail({
            path: item.relative,
            content,
            theme: "light",
          })
          if (rendered) {
            onPersistThumb?.(item.relative, rendered)
          }
          return rendered
        })
        queued.promise
          .then((url) => {
            if (url) memoryThumbs.set(cacheKey, url)
            if (live) {
              setLoaded({ key: cacheKey, src: url })
              setFailed(!url)
            }
          })
          .catch(() => {
            if (live) setFailed(true)
          })
      },
      { rootMargin: "160px" }
    )

    observer.observe(el)
    return () => {
      live = false
      observer.disconnect()
      queued?.cancel()
    }
  }, [
    cachedSrc,
    cacheKey,
    item.id,
    item.missing,
    item.relative,
    item.status,
    item.thumbKey,
    onMarkMissing,
    onPersistThumb,
  ])

  return (
    <div ref={nodeRef} className="drawing-preview">
      {src && !failed ? (
        <img
          src={src}
          alt=""
          decoding="async"
          onError={() => setFailed(true)}
        />
      ) : (
        <span className="berth-thumb-placeholder" aria-hidden="true">
          {item.status === "archived"
            ? "▣"
            : item.missing
              ? "!"
              : failed
                ? "◇"
                : "…"}
        </span>
      )}
    </div>
  )
}

function formatDate(ms, locale) {
  if (!ms) return ""
  return new Date(ms).toLocaleDateString(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
}

export function GalleryPanel({ editor, onGoRevise }) {
  const zh = berth.ui.locale.startsWith("zh")
  const t = useCallback((cn, en) => (zh ? cn : en), [zh])

  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState("")
  const [viewStatus, setViewStatus] = useState("active") // "active" | "archived"
  const [query, setQuery] = useState("")
  const [limit, setLimit] = useState(PAGE_SIZE)
  const [busy, setBusy] = useState(false)

  // 手动导入已有画板抽屉（仅用户主动点击时触发一次）
  const [importOpen, setImportOpen] = useState(false)
  const [scanning, setScanning] = useState(false)
  const [candidates, setCandidates] = useState([])
  const [pickedPaths, setPickedPaths] = useState(() => new Set())

  // 重连源文件 / 编辑备注状态
  const [relinking, setRelinking] = useState(null) // { id, relative }
  const [editingNote, setEditingNote] = useState(null) // { id, note }

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const result = await berth.scripts.run(GALLERY_API, { action: "list" })
      setData(result)
      setError("")
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setLoading(false)
    }
  }, [])

  // 仅在挂载、或当前画板完成保存同步索引时读取轻量 gallery.json（零定时轮询）
  const editorGalleryRev = editor?.galleryRevision ?? 0
  const editorPath = editor?.editorPath ?? null
  useEffect(() => {
    void load()
  }, [load, editorGalleryRev, editorPath])

  const persistThumb = useCallback((relative, thumbSrc) => {
    void berth.scripts
      .run(GALLERY_API, { action: "register", relative, thumbSrc })
      .then((res) => {
        if (res?.items) setData(res)
      })
      .catch(() => {})
  }, [])

  const markMissing = useCallback((id) => {
    void berth.scripts
      .run(GALLERY_API, { action: "updateMeta", id, missing: true })
      .then((res) => {
        if (res?.items) setData(res)
      })
      .catch(() => {})
  }, [])

  // 拖入文件树中的画板：若处于重连模式则直接重连，否则登记进空间图库
  useEffect(
    () =>
      berth.ui.context.onDrop?.((drop) => {
        if (
          drop.kind !== "file" ||
          !/\.excalidraw(?:\.md)?$/i.test(drop.path)
        ) {
          return
        }
        if (relinking) {
          void berth.scripts
            .run(GALLERY_API, {
              action: "relink",
              id: relinking.id,
              relative: drop.path,
            })
            .then((res) => {
              setData(res)
              setRelinking(null)
              return berth.ui.notify(
                t("已重新关联源文件", "Source file relinked")
              )
            })
            .catch((err) =>
              setError(err instanceof Error ? err.message : String(err))
            )
          return
        }
        void berth.scripts
          .run(GALLERY_API, { action: "register", relative: drop.path })
          .then((res) => {
            setData(res)
            return berth.ui.notify(
              t(
                `已加入空间图库：${drop.name}`,
                `Added to gallery: ${drop.name}`
              )
            )
          })
          .catch((err) =>
            setError(err instanceof Error ? err.message : String(err))
          )
      }),
    [relinking, t]
  )

  const items = useMemo(() => data?.items ?? [], [data])
  const activeCount = useMemo(
    () => items.filter((item) => item.status !== "archived").length,
    [items]
  )
  const archivedCount = useMemo(
    () => items.filter((item) => item.status === "archived").length,
    [items]
  )

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    return items.filter((item) => {
      const isArchived = item.status === "archived"
      if (viewStatus === "archived" ? !isArchived : isArchived) return false
      if (!q) return true
      return `${item.title} ${item.relative} ${item.note ?? ""}`
        .toLowerCase()
        .includes(q)
    })
  }, [items, query, viewStatus])

  const shown = filtered.slice(0, limit)

  const openDrawing = async (item) => {
    setBusy(true)
    setError("")
    try {
      await berth.files.open(item.relative)
      if (item.missing) {
        const res = await berth.scripts.run(GALLERY_API, {
          action: "updateMeta",
          id: item.id,
          missing: false,
        })
        setData(res)
      }
    } catch {
      markMissing(item.id)
      setError(
        t(
          `找不到源文件：${item.relative}（已保留记录与快照，可点「重新关联」或「封存」）`,
          `Source file not found: ${item.relative} (record kept; relink or archive it).`
        )
      )
    } finally {
      setBusy(false)
    }
  }

  const toggleArchive = async (item) => {
    const nextStatus = item.status === "archived" ? "active" : "archived"
    setBusy(true)
    setError("")
    try {
      const res = await berth.scripts.run(GALLERY_API, {
        action: "setStatus",
        id: item.id,
        status: nextStatus,
      })
      setData(res)
      await berth.ui.notify(
        nextStatus === "archived"
          ? t(
              `已封存「${item.title}」，后续不再更新`,
              `Archived "${item.title}" (frozen)`
            )
          : t(`已恢复「${item.title}」到进行中`, `Restored "${item.title}"`)
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const removeRecord = async (item) => {
    setBusy(true)
    setError("")
    try {
      const res = await berth.scripts.run(GALLERY_API, {
        action: "remove",
        id: item.id,
      })
      setData(res)
      await berth.ui.notify(
        t(
          `已从图库移出记录「${item.title}」（未删磁盘文件）`,
          `Removed "${item.title}" from gallery index`
        )
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const saveAsTemplate = async (item) => {
    setBusy(true)
    setError("")
    try {
      await berth.scripts.run(LIBRARY_API, {
        action: "add",
        path: item.relative,
        title: item.title,
      })
      await berth.ui.notify(
        t(`已存为模板：${item.title}`, `Saved as template: ${item.title}`)
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const copyItemPath = async (item) => {
    try {
      await copyText(item.relative, t("复制失败", "Copy failed"))
      await berth.ui.notify(
        t(`已复制路径：${item.relative}`, `Copied: ${item.relative}`)
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  const submitRelink = async (e) => {
    e.preventDefault()
    if (!relinking?.relative.trim()) return
    setBusy(true)
    setError("")
    try {
      const res = await berth.scripts.run(GALLERY_API, {
        action: "relink",
        id: relinking.id,
        relative: relinking.relative.trim(),
      })
      setData(res)
      setRelinking(null)
      await berth.ui.notify(t("已重新关联源文件", "Source file relinked"))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const submitNote = async (e) => {
    e.preventDefault()
    if (!editingNote) return
    setBusy(true)
    setError("")
    try {
      const res = await berth.scripts.run(GALLERY_API, {
        action: "updateMeta",
        id: editingNote.id,
        note: editingNote.note,
      })
      setData(res)
      setEditingNote(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const openManualImport = async () => {
    setImportOpen(true)
    setScanning(true)
    setError("")
    try {
      const res = await berth.scripts.run(GALLERY_API, {
        action: "scanCandidates",
      })
      const list = res?.candidates ?? []
      setCandidates(list)
      setPickedPaths(new Set(list.map((c) => c.relative)))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setScanning(false)
    }
  }

  const confirmImport = async (status) => {
    const selected = candidates.filter((c) => pickedPaths.has(c.relative))
    if (!selected.length) return
    setBusy(true)
    setError("")
    try {
      const res = await berth.scripts.run(GALLERY_API, {
        action: "register",
        entries: selected.map((c) => ({
          relative: c.relative,
          title: c.title,
          mtime: c.mtime,
          status,
        })),
      })
      setData(res)
      setImportOpen(false)
      setCandidates([])
      setViewStatus(status)
      await berth.ui.notify(
        status === "archived"
          ? t(
              `已封存导入 ${selected.length} 条记录`,
              `Imported ${selected.length} archived records`
            )
          : t(
              `已纳管 ${selected.length} 张画板`,
              `Added ${selected.length} drawings`
            )
      )
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section
      className="drawing-gallery"
      aria-label={t("空间图库", "Workspace gallery")}
    >
      {/* 状态分段 + 手动导入入口（绝不自动扫描） */}
      <div className="gallery-status-bar">
        <div className="gallery-segmented">
          <button
            type="button"
            className={viewStatus === "active" ? "active" : ""}
            onClick={() => {
              setViewStatus("active")
              setLimit(PAGE_SIZE)
            }}
          >
            {t(`进行中 (${activeCount})`, `Active (${activeCount})`)}
          </button>
          <button
            type="button"
            className={viewStatus === "archived" ? "active" : ""}
            onClick={() => {
              setViewStatus("archived")
              setLimit(PAGE_SIZE)
            }}
          >
            {t(`已封存 (${archivedCount})`, `Archived (${archivedCount})`)}
          </button>
        </div>
        <button
          type="button"
          className="mini-pill-btn"
          disabled={busy || scanning}
          title={t(
            "按需手动查找空间中尚未加入图库的画板，勾选后导入",
            "Manually find untracked drawings in this workspace to import"
          )}
          onClick={() =>
            importOpen ? setImportOpen(false) : void openManualImport()
          }
        >
          {importOpen ? t("收起导入", "Close") : t("+ 导入已有", "+ Import")}
        </button>
      </div>

      {/* 手动一次性扫描导入抽屉 */}
      {importOpen ? (
        <div className="import-drawer">
          <p className="berth-muted">
            {t(
              "仅在你点击时扫描一次。勾选需要加入空间图库的画板，旧图可直接「封存导入」（保留记录不再更新）：",
              "Scanned on demand only. Select drawings to track, or import old ones directly as Archived:"
            )}
          </p>
          {scanning ? (
            <p className="berth-muted">
              {t("正在查找未纳管的画板…", "Finding drawings…")}
            </p>
          ) : candidates.length === 0 ? (
            <p className="berth-muted">
              {t("空间里没有尚未纳管的画板。", "No untracked drawings found.")}
            </p>
          ) : (
            <>
              <div className="import-select-all">
                <label>
                  <input
                    type="checkbox"
                    checked={pickedPaths.size === candidates.length}
                    onChange={(e) =>
                      setPickedPaths(
                        e.target.checked
                          ? new Set(candidates.map((c) => c.relative))
                          : new Set()
                      )
                    }
                  />
                  {t(
                    `已选 ${pickedPaths.size} / ${candidates.length}`,
                    `${pickedPaths.size} / ${candidates.length} selected`
                  )}
                </label>
              </div>
              <ul className="import-list">
                {candidates.map((c) => (
                  <li key={c.relative}>
                    <label title={c.relative}>
                      <input
                        type="checkbox"
                        checked={pickedPaths.has(c.relative)}
                        onChange={(e) =>
                          setPickedPaths((prev) => {
                            const next = new Set(prev)
                            if (e.target.checked) next.add(c.relative)
                            else next.delete(c.relative)
                            return next
                          })
                        }
                      />
                      <span>{c.relative}</span>
                    </label>
                  </li>
                ))}
              </ul>
              <div className="berth-actions">
                <button
                  type="button"
                  className="berth-primary"
                  disabled={busy || pickedPaths.size === 0}
                  onClick={() => void confirmImport("active")}
                >
                  {t("加入进行中", "Add as active")}
                </button>
                <button
                  type="button"
                  disabled={busy || pickedPaths.size === 0}
                  onClick={() => void confirmImport("archived")}
                >
                  {t("封存导入", "Import as archived")}
                </button>
              </div>
            </>
          )}
        </div>
      ) : null}

      {/* 搜索框 */}
      <div className="gallery-toolbar">
        <input
          type="search"
          className="search"
          placeholder={t(
            viewStatus === "archived"
              ? "搜索已封存记录、路径或备注…"
              : "搜索进行中画板、路径或备注…",
            "Search drawings, path, or note…"
          )}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setLimit(PAGE_SIZE)
          }}
        />
      </div>

      {editor?.editorPath ? (
        <div className="gallery-active-bar">
          <span className="gallery-active-name" title={editor.editorPath}>
            {t("当前：", "Active: ")}
            {editor.editorPath}
          </span>
          <button type="button" className="mini-pill-btn" onClick={onGoRevise}>
            {t("改图 / 历史 →", "Revise →")}
          </button>
        </div>
      ) : null}

      {error ? (
        <p className="berth-error-text" role="alert">
          {error}
        </p>
      ) : null}

      {loading && !data ? (
        <p className="berth-muted center">
          {t("加载图库索引…", "Loading gallery…")}
        </p>
      ) : null}

      {data && !data.hasProject ? (
        <p className="berth-muted center">
          {t("请先打开一个项目空间。", "Open a workspace project first.")}
        </p>
      ) : null}

      {data?.hasProject && filtered.length === 0 ? (
        <div className="berth-muted center gallery-empty">
          {query.trim() ? (
            <p>{t("没有匹配的画板记录。", "No matching records.")}</p>
          ) : viewStatus === "archived" ? (
            <p>
              {t(
                "还没有已封存的画板。对不再需要更新的旧图点「封存」，即可冻结缩略图并保留记录。",
                "No archived drawings yet. Archive old drawings to freeze their snapshot and keep a record."
              )}
            </p>
          ) : (
            <>
              <p>
                {t(
                  "空间图库采用零扫描模式：打开/新建画板会自动登记，也可把文件树里的画板拖进来，或点上方「+ 导入已有」勾选导入。",
                  "Zero-scan mode: opening/creating a drawing registers it automatically, or drag one here / click “+ Import”."
                )}
              </p>
            </>
          )}
        </div>
      ) : null}

      <ul className="gallery-list">
        {shown.map((item) => {
          const isCurrent = editor?.editorPath === item.relative
          const isArchived = item.status === "archived"
          const isRelinking = relinking?.id === item.id
          const isEditingNote = editingNote?.id === item.id

          return (
            <li
              key={item.id}
              className={[
                "gallery-card",
                isCurrent ? "current" : "",
                isArchived ? "archived" : "",
                item.missing ? "missing" : "",
              ]
                .filter(Boolean)
                .join(" ")}
            >
              <button
                type="button"
                className="gallery-card-open"
                title={item.relative}
                disabled={busy}
                onClick={() => void openDrawing(item)}
              >
                <StaticThumb
                  item={item}
                  onPersistThumb={persistThumb}
                  onMarkMissing={markMissing}
                />
                <div className="gallery-card-meta">
                  <div className="gallery-card-title-row">
                    <span className="gallery-card-title">{item.title}</span>
                    {isArchived ? (
                      <span className="gallery-badge frozen">
                        {t("已封存", "Frozen")}
                      </span>
                    ) : null}
                    {item.missing ? (
                      <span className="gallery-badge warn">
                        {t("源文件缺失", "Missing")}
                      </span>
                    ) : null}
                  </div>
                  <span className="gallery-card-dir" title={item.relative}>
                    {item.relative}
                  </span>
                  {item.note ? (
                    <span className="gallery-card-note">{item.note}</span>
                  ) : null}
                  {isArchived && item.archivedAt ? (
                    <span className="gallery-card-date">
                      {t("封存于 ", "Archived ")}
                      {formatDate(item.archivedAt, berth.ui.locale)}
                    </span>
                  ) : null}
                </div>
              </button>

              {/* 内联重新关联表单 */}
              {isRelinking ? (
                <form
                  className="inline-form card-subform"
                  onSubmit={submitRelink}
                >
                  <input
                    type="text"
                    autoFocus
                    placeholder={t(
                      "输入新相对路径，或直接从文件树拖入画板…",
                      "Enter new relative path, or drag the file here…"
                    )}
                    value={relinking.relative}
                    onChange={(e) =>
                      setRelinking({ ...relinking, relative: e.target.value })
                    }
                  />
                  <div className="berth-actions">
                    <button
                      type="submit"
                      className="berth-primary"
                      disabled={busy}
                    >
                      {t("确认关联", "Relink")}
                    </button>
                    <button type="button" onClick={() => setRelinking(null)}>
                      {t("取消", "Cancel")}
                    </button>
                  </div>
                </form>
              ) : null}

              {/* 内联备注表单 */}
              {isEditingNote ? (
                <form
                  className="inline-form card-subform"
                  onSubmit={submitNote}
                >
                  <input
                    type="text"
                    autoFocus
                    placeholder={t(
                      "写一句备注（如用途、版本说明）…",
                      "Add a note…"
                    )}
                    value={editingNote.note}
                    onChange={(e) =>
                      setEditingNote({ ...editingNote, note: e.target.value })
                    }
                  />
                  <div className="berth-actions">
                    <button
                      type="submit"
                      className="berth-primary"
                      disabled={busy}
                    >
                      {t("保存", "Save")}
                    </button>
                    <button type="button" onClick={() => setEditingNote(null)}>
                      {t("取消", "Cancel")}
                    </button>
                  </div>
                </form>
              ) : null}

              <div className="gallery-card-footer">
                {item.missing ? (
                  <button
                    type="button"
                    className="mini-link-btn"
                    disabled={busy}
                    onClick={() =>
                      setRelinking({ id: item.id, relative: item.relative })
                    }
                  >
                    {t("重新关联", "Relink")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="mini-link-btn"
                  disabled={busy}
                  onClick={() => void toggleArchive(item)}
                >
                  {isArchived ? t("恢复", "Restore") : t("封存", "Archive")}
                </button>
                <button
                  type="button"
                  className="mini-link-btn"
                  disabled={busy}
                  onClick={() => void copyItemPath(item)}
                >
                  {t("复制路径", "Copy path")}
                </button>
                <button
                  type="button"
                  className="mini-link-btn"
                  disabled={busy}
                  onClick={() =>
                    setEditingNote({ id: item.id, note: item.note ?? "" })
                  }
                >
                  {t("备注", "Note")}
                </button>
                {!isArchived && !item.missing ? (
                  <button
                    type="button"
                    className="mini-link-btn"
                    disabled={busy}
                    onClick={() => void saveAsTemplate(item)}
                  >
                    {t("存为模板", "Template")}
                  </button>
                ) : null}
                <button
                  type="button"
                  className="mini-link-btn"
                  disabled={busy}
                  onClick={() => void removeRecord(item)}
                >
                  {t("移出", "Remove")}
                </button>
              </div>
            </li>
          )
        })}
      </ul>

      {filtered.length > limit ? (
        <button
          type="button"
          className="load-more-btn"
          onClick={() => setLimit((n) => n + PAGE_SIZE)}
        >
          {t(
            `显示更多（还有 ${filtered.length - limit} 条）`,
            `Show more (${filtered.length - limit} remaining)`
          )}
        </button>
      ) : null}
    </section>
  )
}
