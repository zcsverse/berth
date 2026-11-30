// 素材库面板（统一 6 大分类：模板 / 参考图 / 组件与图标 / 配色 / 提示词 / 风格）：
// - 参考图：并发限流（max 3）+ 自动缩图缓存 + 分页（24/页）+ 支持 Ctrl+V 粘贴图片 / 选择文件 / 拖入文件树！
// - 模板：支持一键「把当前画板存为模板」、新建画板、带上勾选的附加素材交给 Agent。
// - 组件与图标：直接挂载支持离线/在线管理的 LibraryPanel。
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { copyText } from "./clipboard.js"
import { LibraryPanel } from "./library-panel.jsx"
import {
  createLruCache,
  createRenderQueue,
  downscaleDataUrl,
} from "./render-queue.js"

const API = "private/library.js"
const PAGE_SIZE = 24
const refThumbCache = createLruCache(120)
const refFetchQueue = createRenderQueue(3)

const CATEGORIES = [
  ["template", "模板", "Templates"],
  ["reference", "参考图", "References"],
  ["shapes", "组件与图标", "Shapes"],
  ["palette", "配色", "Palettes"],
  ["prompt", "提示词", "Prompts"],
  ["style", "风格", "Styles"],
]

/** 带并发限制、自动缩放与 LRU 缓存的参考图预览。 */
function ReferencePreview({ item }) {
  const cachedUrl = refThumbCache.get(item.id) ?? null
  const [loaded, setLoaded] = useState(null)
  const nodeRef = useRef(null)
  const url = cachedUrl ?? (loaded?.id === item.id ? loaded.url : null)

  useEffect(() => {
    if (!item.thumb || cachedUrl) return
    const el = nodeRef.current
    if (!el) return
    let live = true
    let queued = null

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return
        observer.disconnect()
        queued = refFetchQueue.enqueue(async () => {
          const full = await berth.scripts.run(API, {
            action: "get",
            id: item.id,
          })
          if (!full?.thumbUrl) return null
          return downscaleDataUrl(full.thumbUrl, 480)
        })
        queued.promise
          .then((thumb) => {
            if (thumb) refThumbCache.set(item.id, thumb)
            if (live && thumb) setLoaded({ id: item.id, url: thumb })
          })
          .catch(() => {})
      },
      { rootMargin: "160px" }
    )
    observer.observe(el)
    return () => {
      live = false
      observer.disconnect()
      queued?.cancel()
    }
  }, [cachedUrl, item.id, item.thumb])

  return (
    <div className="material-reference" ref={nodeRef}>
      {url ? <img src={url} alt={item.title} decoding="async" /> : null}
    </div>
  )
}

/** 读取本地 File / 剪贴板 Blob 并缩放为适合存储的 dataUrl + 尺寸。 */
function readImageBlob(blob, maxDim = 1600) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () =>
      reject(new Error("读取图片失败 / Failed to read image"))
    reader.onload = () => {
      const rawUrl = String(reader.result ?? "")
      const img = new Image()
      img.onload = () => {
        const w = img.naturalWidth || 800
        const h = img.naturalHeight || 600
        if (w <= maxDim && h <= maxDim && rawUrl.length < 1_500_000) {
          resolve({ dataUrl: rawUrl, width: w, height: h })
          return
        }
        const scale = Math.min(1, maxDim / Math.max(w, h))
        const cw = Math.max(1, Math.round(w * scale))
        const ch = Math.max(1, Math.round(h * scale))
        const canvas = document.createElement("canvas")
        canvas.width = cw
        canvas.height = ch
        const ctx = canvas.getContext("2d")
        if (!ctx) {
          resolve({ dataUrl: rawUrl, width: w, height: h })
          return
        }
        ctx.drawImage(img, 0, 0, cw, ch)
        resolve({
          dataUrl: canvas.toDataURL("image/webp", 0.85),
          width: cw,
          height: ch,
        })
      }
      img.onerror = () => resolve({ dataUrl: rawUrl, width: 800, height: 600 })
      img.src = rawUrl
    }
    reader.readAsDataURL(blob)
  })
}

export function MaterialsPanel({ editor }) {
  const zh = berth.ui.locale.startsWith("zh")
  const t = (cn, en) => (zh ? cn : en)

  const [kind, setKind] = useState("template")
  const [data, setData] = useState(null)
  const [query, setQuery] = useState("")
  const [limit, setLimit] = useState(PAGE_SIZE)
  const [form, setForm] = useState(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [extras, setExtras] = useState(() => new Set())
  const [expanded, setExpanded] = useState(null)

  const inFlight = useRef(false)
  const refFileInput = useRef(null)

  const call = useCallback((input) => berth.scripts.run(API, input), [])
  const reload = useCallback(async () => {
    setData(await call({ action: "list" }))
  }, [call])

  const run = useCallback(async (work) => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError("")
    try {
      await work()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : String(reason))
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }, [])

  useEffect(() => {
    void run(async () => {
      await reload()
      const saved = await berth.storage.get("extras").catch(() => null)
      if (Array.isArray(saved)) setExtras(new Set(saved))
    })
  }, [reload, run])

  // 文件树拖入（非 shapes 分类时处理图片 / 模板 / 文档）
  useEffect(
    () =>
      berth.ui.context.onDrop?.((file) => {
        if (file.kind !== "file" || kind === "shapes") return
        if (/\.excalidrawlib$/i.test(file.path)) return
        void run(async () => {
          const added = await call({ action: "add", path: file.path, kind })
          await reload()
          setKind(added.kind)
          await berth.ui.notify(
            t(`已入库：${added.title}`, `Added: ${added.title}`)
          )
        })
      }),
    [kind, call, reload, run, zh]
  )

  // 参考图分类下支持直接 Ctrl/⌘+V 粘贴剪贴板图片入库
  useEffect(() => {
    if (kind !== "reference") return
    const onPaste = (event) => {
      const items = event.clipboardData?.items
      if (!items) return
      for (const entry of items) {
        if (entry.type.startsWith("image/")) {
          const blob = entry.getAsFile()
          if (!blob) continue
          event.preventDefault()
          void run(async () => {
            const { dataUrl, width, height } = await readImageBlob(blob)
            const stamp = new Date()
              .toISOString()
              .slice(0, 16)
              .replace("T", " ")
            const added = await call({
              action: "addImageData",
              title: t(`剪贴板参考图 ${stamp}`, `Pasted reference ${stamp}`),
              dataUrl,
              width,
              height,
            })
            await reload()
            await berth.ui.notify(
              t(
                `已保存参考图：${added.title}`,
                `Saved reference: ${added.title}`
              )
            )
          })
          return
        }
      }
    }
    window.addEventListener("paste", onPaste)
    return () => window.removeEventListener("paste", onPaste)
  }, [kind, call, reload, run, zh])

  const selectKind = (next) => {
    setKind(next)
    setQuery("")
    setLimit(PAGE_SIZE)
    setForm(null)
    setExpanded(null)
    setError("")
  }

  const toggleExtra = (item) =>
    run(async () => {
      const next = new Set(extras)
      if (next.has(item.id)) next.delete(item.id)
      else next.add(item.id)
      await berth.storage.set("extras", [...next])
      setExtras(next)
    })

  const selectedExtras = useMemo(
    () =>
      (data?.items ?? []).filter(
        (item) => item.kind !== "template" && extras.has(item.id)
      ),
    [data, extras]
  )

  const filteredItems = useMemo(() => {
    const term = query.trim().toLowerCase()
    return (data?.items ?? []).filter(
      (item) =>
        item.kind === kind &&
        (!term ||
          [
            item.title,
            item.excerpt,
            ...(item.tags ?? []),
            ...(item.colors ?? []),
          ].some((part) =>
            String(part ?? "")
              .toLowerCase()
              .includes(term)
          ))
    )
  }, [data, kind, query])

  const removedItems = useMemo(
    () => (data?.removed ?? []).filter((item) => item.kind === kind),
    [data, kind]
  )

  const filePath = (item) => `${data?.dir}/${item.path}`

  const toClipboard = async (value) => {
    await copyText(value, t("剪贴板不可用", "Clipboard unavailable"))
    await berth.ui.notify(t("已复制", "Copied"))
  }

  const sendToAgent = (templateItem) =>
    run(async () => {
      const lines = [
        t(
          "先运行 `berth tools show excalidraw`，按 skill `excalidraw-diagram` 来画图。",
          "Run `berth tools show excalidraw` first and follow the `excalidraw-diagram` skill."
        ),
      ]
      if (templateItem) {
        lines.push(
          templateItem.path
            ? `${t("以这个画板为起点", "Start from this drawing")}: \`${filePath(templateItem)}\``
            : `${t("以起手模板为起点", "Start from template")}「${templateItem.title}」(\`berth tools call excalidraw private/library.js --input '${JSON.stringify({ action: "get", id: templateItem.id })}'\`)`
        )
      }
      for (const asset of selectedExtras) {
        const label =
          CATEGORIES.find(([id]) => id === asset.kind)?.[zh ? 1 : 2] ??
          asset.kind
        lines.push(
          `${label} · ${asset.title}: ${asset.colors?.join(", ") || `\`${filePath(asset)}\``}`
        )
      }
      await berth.agent.attach({
        label: templateItem?.title ?? t("画图素材", "Drawing materials"),
        text: `${lines.join("\n")}\n${t("要求：", "Requirements: ")}`,
      })
    })

  const saveCurrentDrawingAsTemplate = () =>
    run(async () => {
      if (!editor?.editorPath) return
      const defaultTitle = editor.editorPath
        .split("/")
        .pop()
        .replace(/\.excalidraw(?:\.md)?$/i, "")
      const added = await call({
        action: "add",
        path: editor.editorPath,
        title: defaultTitle,
      })
      await reload()
      await berth.ui.notify(
        t(`已存为模板：${added.title}`, `Saved as template: ${added.title}`)
      )
    })

  const canWriteText = ["prompt", "palette", "style"].includes(kind)
  const title = CATEGORIES.find(([id]) => id === kind)?.[zh ? 1 : 2] ?? ""
  const visibleItems = filteredItems.slice(0, limit)

  return (
    <section className="materials" aria-label={t("素材库", "Materials")}>
      <nav
        className="material-groups"
        aria-label={t("素材分类", "Material categories")}
      >
        {CATEGORIES.map(([id, cn, en]) => (
          <button
            key={id}
            type="button"
            aria-pressed={kind === id}
            disabled={busy}
            onClick={() => selectKind(id)}
          >
            {t(cn, en)}
          </button>
        ))}
      </nav>

      {kind === "shapes" ? (
        <LibraryPanel
          key={editor?.path ?? editor?.editorPath ?? "offline"}
          editorPath={editor?.editorPath ?? null}
          selected={editor?.selected ?? 0}
          libraryRevision={editor?.libraryRevision ?? 0}
          librarySaving={editor?.librarySaving ?? false}
          libraryError={editor?.libraryError ?? null}
        />
      ) : (
        <>
          <div className="materials-head">
            <h2>{title}</h2>
            <div className="materials-head-actions">
              {kind === "template" && editor?.editorPath ? (
                <button
                  type="button"
                  className="action"
                  disabled={busy}
                  onClick={saveCurrentDrawingAsTemplate}
                >
                  {t("当前画板存为模板", "Save drawing as template")}
                </button>
              ) : null}
              {kind === "reference" ? (
                <button
                  type="button"
                  className="action"
                  disabled={busy}
                  onClick={() => refFileInput.current?.click()}
                >
                  {t("+ 上传图片", "+ Upload image")}
                </button>
              ) : null}
              {canWriteText && !form ? (
                <button
                  type="button"
                  className="action"
                  disabled={busy}
                  onClick={() => setForm({ title: "", value: "" })}
                >
                  {t(`+ 添加${title}`, `+ Add ${title.toLowerCase()}`)}
                </button>
              ) : null}
            </div>
          </div>

          <input
            ref={refFileInput}
            type="file"
            accept="image/*"
            hidden
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ""
              if (!file) return
              void run(async () => {
                const { dataUrl, width, height } = await readImageBlob(file)
                const stem = file.name.replace(/\.[^.]+$/, "")
                const added = await call({
                  action: "addImageData",
                  title: stem,
                  dataUrl,
                  width,
                  height,
                })
                await reload()
                await berth.ui.notify(
                  t(
                    `已添加参考图：${added.title}`,
                    `Added reference: ${added.title}`
                  )
                )
              })
            }}
          />

          {error ? (
            <p className="berth-error-text" role="alert">
              {error}
            </p>
          ) : null}

          {kind === "reference" ? (
            <p className="berth-muted">
              {t(
                "支持上传图片、从文件树拖入图片，或直接按 Ctrl/⌘+V 粘贴截图入库。",
                "Upload, drag from the file tree, or press Ctrl/⌘+V to paste an image."
              )}
            </p>
          ) : null}

          {selectedExtras.length > 0 ? (
            <button
              type="button"
              className="action wide"
              disabled={busy}
              onClick={() => sendToAgent(null)}
            >
              {t(
                `把已选素材交给 Agent（${selectedExtras.length}）`,
                `Send selected materials (${selectedExtras.length})`
              )}
            </button>
          ) : null}

          {canWriteText && form ? (
            <form
              className="material-form"
              onSubmit={(event) => {
                event.preventDefault()
                void run(async () => {
                  await call(
                    kind === "palette"
                      ? {
                          action: "addPalette",
                          title: form.title,
                          colors: form.value,
                        }
                      : {
                          action: "addText",
                          kind,
                          title: form.title,
                          text: form.value,
                        }
                  )
                  await reload()
                  setForm(null)
                  setQuery("")
                })
              }}
            >
              <input
                required
                className="field"
                placeholder={t("名称", "Name")}
                value={form.title}
                onChange={(e) => setForm({ ...form, title: e.target.value })}
              />
              <textarea
                required
                rows={4}
                className="field"
                placeholder={
                  kind === "palette"
                    ? "#1864AB, #FFD166, #F1F3F5"
                    : t("输入正文…", "Enter text…")
                }
                value={form.value}
                onChange={(e) => setForm({ ...form, value: e.target.value })}
              />
              <div className="actions">
                <button type="submit" className="action" disabled={busy}>
                  {t("保存", "Save")}
                </button>
                <button
                  type="button"
                  className="action quiet"
                  onClick={() => setForm(null)}
                >
                  {t("取消", "Cancel")}
                </button>
              </div>
            </form>
          ) : null}

          <input
            type="search"
            className="search material-search"
            value={query}
            placeholder={t(
              `搜索${title}（${filteredItems.length}）…`,
              `Search ${title.toLowerCase()} (${filteredItems.length})…`
            )}
            onChange={(e) => {
              setQuery(e.target.value)
              setLimit(PAGE_SIZE)
            }}
          />

          {data && !filteredItems.length ? (
            <p className="berth-muted center">
              {query.trim()
                ? t("没有匹配的素材。", "No matching materials.")
                : t("这个分类还没有素材。", "Nothing in this category yet.")}
            </p>
          ) : null}

          <ul>
            {visibleItems.map((item) => {
              const palette =
                item.colors?.filter((c) => /^#[0-9A-F]{6}$/i.test(c)) ?? []
              return (
                <li className="card material-card" key={item.id}>
                  {item.thumbAsset ? (
                    <img
                      className="thumb"
                      src={item.thumbAsset}
                      alt=""
                      loading="lazy"
                      decoding="async"
                    />
                  ) : null}
                  {kind === "reference" ? (
                    <ReferencePreview item={item} />
                  ) : null}
                  <strong>{item.title}</strong>
                  {palette.length > 0 ? (
                    <div className="material-swatches">
                      {palette.map((color) => (
                        <button
                          key={color}
                          type="button"
                          title={color}
                          aria-label={`${t("复制", "Copy")} ${color}`}
                          style={{ backgroundColor: color }}
                          onClick={() => run(() => toClipboard(color))}
                        />
                      ))}
                    </div>
                  ) : null}
                  {item.excerpt ? (
                    <p className="excerpt">{item.excerpt}</p>
                  ) : null}
                  {expanded?.id === item.id ? (
                    <pre className="material-text">{expanded.prompt}</pre>
                  ) : null}
                  {kind !== "template" ? (
                    <label className="material-pick">
                      <input
                        type="checkbox"
                        checked={extras.has(item.id)}
                        disabled={busy}
                        onChange={() => toggleExtra(item)}
                      />
                      {t("用于下次画图", "Use for next drawing")}
                    </label>
                  ) : null}
                  <div className="actions">
                    {kind === "template" ? (
                      <>
                        <button
                          type="button"
                          className="action"
                          disabled={busy}
                          onClick={() =>
                            run(async () => {
                              const { path } = await call({
                                action: "create",
                                id: item.id,
                              })
                              await berth.files.open(path)
                            })
                          }
                        >
                          {t("新建画板", "New drawing")}
                        </button>
                        <button
                          type="button"
                          className="action quiet"
                          disabled={busy}
                          onClick={() => sendToAgent(item)}
                        >
                          {t("按这个画", "Draw like this")}
                        </button>
                      </>
                    ) : null}
                    {palette.length > 0 ? (
                      <button
                        type="button"
                        className="action quiet"
                        disabled={busy}
                        onClick={() =>
                          run(() => toClipboard(palette.join(", ")))
                        }
                      >
                        {t("复制色值", "Copy colors")}
                      </button>
                    ) : null}
                    {item.hasPrompt ? (
                      <>
                        <button
                          type="button"
                          className="action quiet"
                          disabled={busy}
                          onClick={() =>
                            expanded?.id === item.id
                              ? setExpanded(null)
                              : run(async () =>
                                  setExpanded(
                                    await call({ action: "get", id: item.id })
                                  )
                                )
                          }
                        >
                          {expanded?.id === item.id
                            ? t("收起", "Close")
                            : t("查看全文", "Read")}
                        </button>
                        <button
                          type="button"
                          className="action quiet"
                          disabled={busy}
                          onClick={() =>
                            run(async () =>
                              toClipboard(
                                (await call({ action: "get", id: item.id }))
                                  .prompt ?? ""
                              )
                            )
                          }
                        >
                          {t("复制", "Copy")}
                        </button>
                      </>
                    ) : null}
                    {item.path && kind !== "palette" ? (
                      <button
                        type="button"
                        className="action quiet"
                        disabled={busy}
                        onClick={() =>
                          run(() => berth.files.open(filePath(item)))
                        }
                      >
                        {t("打开", "Open")}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="action quiet"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          await call({ action: "remove", id: item.id })
                          await reload()
                        })
                      }
                    >
                      {t("移除", "Remove")}
                    </button>
                  </div>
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

          {removedItems.length > 0 ? (
            <details className="removed-details">
              <summary>
                {t(
                  `已移除（${removedItems.length}）`,
                  `Removed (${removedItems.length})`
                )}
              </summary>
              <ul>
                {removedItems.map((item) => (
                  <li className="removed-row" key={item.id}>
                    <span className="grow">{item.title}</span>
                    <button
                      type="button"
                      className="action quiet"
                      disabled={busy}
                      onClick={() =>
                        run(async () => {
                          await call({ action: "restore", id: item.id })
                          await reload()
                        })
                      }
                    >
                      {t("恢复", "Restore")}
                    </button>
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
        </>
      )}
    </section>
  )
}
