// 空间画板索引与静态缩略图存储（零自动扫描，事件驱动 O(1) 维护）：
// - 每个空间独立保存 `${storage}/spaces/<spaceKey>/gallery.json`；
// - list: 仅读索引 JSON，不做任何目录扫描或批量 stat；
// - register: 新建 / 打开 / 保存 / 拖入画板时 O(1) 登记或增量刷新单张静态缩略图（已封存条目默认冻结不覆写）；
// - setStatus: 在 `active`（进行中）与 `archived`（已封存/冻结）间切换；
// - relink / updateMeta / remove: 处理源文件移动、缺失标记、备注编辑与移出索引（绝不删除磁盘画板）；
// - scanCandidates: 仅在用户主动点击「导入已有画板」时手动触发一次，返回尚未纳管的候选清单供勾选。

const DRAWING = /\.excalidraw(?:\.md)?$/i
const SKIP_DIRS = [
  ".git",
  "node_modules",
  "target",
  ".next",
  "dist",
  "out",
  "build",
  ".venv",
  "venv",
  "__pycache__",
  ".cargo",
  ".codegraph",
  ".cache",
  "vendor",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  "coverage",
  ".plugin-staging",
]
const SKIP_SET = new Set(SKIP_DIRS)
const MAX_THUMB_BYTES = 512 * 1024

const join = (dir, name) => `${dir.replace(/[\\/]+$/, "")}/${name}`
const within = (path, root) => path === root || path.startsWith(join(root, ""))

function shortHash(text) {
  let h1 = 5381
  let h2 = 52711
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i)
    h1 = ((h1 << 5) + h1 + ch) | 0
    h2 = ((h2 << 5) + h2) ^ ch
  }
  return `${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`
}

function normalizeRelative(raw, root) {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/\\/g, "/")
  if (!cleaned) throw new Error("drawing path is required")
  const normalizedRoot = root.replace(/\\/g, "/").replace(/\/+$/, "")
  if (cleaned.startsWith(`${normalizedRoot}/`)) {
    return cleaned.slice(normalizedRoot.length + 1)
  }
  return cleaned.replace(/^\.?\//, "")
}

function fileNameOf(relative) {
  return relative.split("/").pop() || relative
}

function defaultTitleOf(relative) {
  return fileNameOf(relative).replace(/\.excalidraw(?:\.md)?$/i, "")
}

function thumbFile(key) {
  const safe = String(key ?? "").replace(/[^a-zA-Z0-9_-]/g, "")
  if (!safe || safe.length > 80) throw new Error("invalid thumbnail cache key")
  return `${berth.storage.dir}/thumb-cache/${safe}.txt`
}

async function resolveSpace() {
  const project = await berth.env.project()
  if (!project?.root) return null
  const root = await berth.fs.resolve(project.root).catch(() => project.root)
  const spaceKey = `s-${shortHash(root)}`
  return {
    project,
    root,
    spaceKey,
    indexPath: `${berth.storage.dir}/spaces/${spaceKey}/gallery.json`,
  }
}

async function readIndex(space) {
  try {
    const parsed = JSON.parse(await berth.fs.readText(space.indexPath))
    return {
      version: 1,
      root: space.root,
      items: Array.isArray(parsed?.items) ? parsed.items : [],
    }
  } catch (error) {
    if (error.reason === "not-found") {
      return { version: 1, root: space.root, items: [] }
    }
    throw error
  }
}

async function writeIndex(space, index) {
  await berth.fs.mkdir(`${berth.storage.dir}/spaces/${space.spaceKey}`)
  await berth.fs.writeText(
    space.indexPath,
    JSON.stringify(
      { version: 1, root: space.root, items: index.items },
      null,
      1
    ) + "\n"
  )
}

async function saveThumb(key, src) {
  if (typeof src !== "string" || !src.startsWith("data:image/")) return false
  if (src.length > MAX_THUMB_BYTES) return false
  await berth.fs.mkdir(`${berth.storage.dir}/thumb-cache`)
  await berth.fs.writeText(thumbFile(key), src)
  return true
}

function sortItems(items) {
  return [...items].sort(
    (a, b) =>
      (b.updatedAt ?? 0) - (a.updatedAt ?? 0) ||
      String(a.relative).localeCompare(String(b.relative))
  )
}

/** 仅手动导入时调用：优先 rg，不可用时回退剪枝目录遍历。 */
async function scanWorkspacePaths(root) {
  const storage = await berth.fs
    .resolve(berth.storage.dir)
    .catch(() => berth.storage.dir)
  const home = storage.replace(/[/\\]state[/\\][^/\\]+$/, "")
  const internal = [
    ...["tools", ".plugin-staging"].map((name) => join(home, name)),
    ...[
      "history",
      "history-by-id",
      "drawing-ids",
      "library",
      "thumb-cache",
      "spaces",
    ].map((name) => join(storage, name)),
  ]
  if (internal.some((dir) => within(root, dir))) return []

  if (berth.process?.exec) {
    try {
      const args = [
        "--files",
        "--no-ignore-vcs",
        "--hidden",
        "-g",
        "*.excalidraw",
        "-g",
        "*.excalidraw.md",
        ...SKIP_DIRS.flatMap((dir) => ["-g", `!**/${dir}/**`]),
      ]
      const res = await berth.process.exec("rg", args, {
        cwd: root,
        timeoutMs: 8000,
      })
      if (res.code === 0 || res.code === 1) {
        return res.stdout
          .split(/\r?\n/)
          .map((line) => line.trim().replace(/^\.\//, "").replace(/\\/g, "/"))
          .filter(
            (rel) =>
              rel &&
              DRAWING.test(rel) &&
              !internal.some((bad) => within(join(root, rel), bad))
          )
      }
    } catch {
      // 回退目录遍历
    }
  }

  const found = []
  const pending = [root]
  while (pending.length) {
    const dir = pending.pop()
    let names
    try {
      names = await berth.fs.list(dir)
    } catch {
      continue
    }
    for (let i = 0; i < names.length; i += 32) {
      await Promise.all(
        names.slice(i, i + 32).map(async (name) => {
          if (SKIP_SET.has(name)) return
          const path = join(dir, name)
          if (internal.some((bad) => within(path, bad))) return
          try {
            const info = await berth.fs.stat(path)
            if (!info) return
            if (info.kind === "dir") {
              if ((await berth.fs.resolve(path)) !== path) return
              pending.push(path)
            } else if (info.kind === "file" && DRAWING.test(name)) {
              if ((await berth.fs.resolve(path)) !== path) return
              found.push(path.slice(join(root, "").length))
            }
          } catch {
            // 忽略单个不可读条目
          }
        })
      )
    }
  }
  return found
}

/** 登记或更新单条（或批量）空间画板记录；已封存条目默认冻结不动。 */
async function registerEntries(space, input) {
  const index = await readIndex(space)
  const list = Array.isArray(input?.entries) ? input.entries : [input]
  const now = Date.now()
  let changed = false

  for (const raw of list) {
    if (!raw?.relative && !raw?.path) continue
    const relative = normalizeRelative(raw.relative ?? raw.path, space.root)
    if (!DRAWING.test(relative)) continue

    let item = index.items.find((entry) => entry.relative === relative)
    const desiredStatus = raw.status === "archived" ? "archived" : "active"

    if (!item) {
      const id = `g-${shortHash(`${space.spaceKey}:${relative}`)}`
      item = {
        id,
        name: fileNameOf(relative),
        title: String(raw.title ?? "").trim() || defaultTitleOf(relative),
        relative,
        path: join(space.project.root, relative),
        status: desiredStatus,
        missing: false,
        thumbKey: null,
        createdAt: now,
        updatedAt: Number(raw.mtime) || now,
        archivedAt: desiredStatus === "archived" ? now : null,
        note: String(raw.note ?? "").trim(),
      }
      index.items.unshift(item)
      changed = true
    } else {
      // 已封存条目默认完全冻结：不刷新时间戳也不覆写静态缩略图
      if (item.status === "archived" && !raw.forceUpdate) {
        continue
      }
      if (raw.title && String(raw.title).trim()) {
        item.title = String(raw.title).trim()
      }
      item.path = join(space.project.root, relative)
      item.name = fileNameOf(relative)
      item.missing = false
      item.updatedAt = now
      changed = true
    }

    if (
      typeof raw.thumbSrc === "string" &&
      raw.thumbSrc.startsWith("data:image/")
    ) {
      const key = `t-${shortHash(`${space.spaceKey}:${item.id}`)}`
      if (await saveThumb(key, raw.thumbSrc)) {
        item.thumbKey = key
        changed = true
      }
    }
  }

  if (changed) {
    index.items = sortItems(index.items)
    await writeIndex(space, index)
  }
  return { hasProject: true, root: space.root, items: index.items }
}

export default async function gallery(input) {
  const action = input?.action ?? "list"

  // 缩略图缓存读写不依赖项目上下文
  if (action === "getThumb") {
    try {
      const src = await berth.fs.readText(thumbFile(input?.key))
      return { src: src || null }
    } catch (error) {
      if (error.reason === "not-found") return { src: null }
      throw error
    }
  }
  if (action === "putThumb") {
    const saved = await saveThumb(input?.key, input?.src)
    return { saved }
  }

  const space = await resolveSpace()
  if (!space) {
    return { hasProject: false, root: null, items: [], candidates: [] }
  }

  if (action === "list") {
    const index = await readIndex(space)
    return {
      hasProject: true,
      root: space.root,
      items: sortItems(index.items),
    }
  }

  if (action === "register") {
    return registerEntries(space, input)
  }

  if (action === "setStatus") {
    const status = input?.status === "archived" ? "archived" : "active"
    const index = await readIndex(space)
    const item = index.items.find((entry) => entry.id === input?.id)
    if (!item) throw new Error(`gallery item not found: ${input?.id}`)
    item.status = status
    item.archivedAt = status === "archived" ? Date.now() : null
    if (status === "active") item.updatedAt = Date.now()
    await writeIndex(space, index)
    return { hasProject: true, root: space.root, items: sortItems(index.items) }
  }

  if (action === "updateMeta") {
    const index = await readIndex(space)
    const item = index.items.find((entry) => entry.id === input?.id)
    if (!item) throw new Error(`gallery item not found: ${input?.id}`)
    if (typeof input.title === "string" && input.title.trim()) {
      item.title = input.title.trim()
    }
    if (typeof input.note === "string") {
      item.note = input.note.trim()
    }
    if (typeof input.missing === "boolean") {
      item.missing = input.missing
    }
    await writeIndex(space, index)
    return { hasProject: true, root: space.root, items: sortItems(index.items) }
  }

  if (action === "relink") {
    const index = await readIndex(space)
    const item = index.items.find((entry) => entry.id === input?.id)
    if (!item) throw new Error(`gallery item not found: ${input?.id}`)
    const relative = normalizeRelative(
      input?.relative ?? input?.path,
      space.root
    )
    if (!DRAWING.test(relative)) {
      throw new Error(
        "请选择 .excalidraw 或 .excalidraw.md 文件 / Choose an .excalidraw file"
      )
    }
    const targetPath = join(space.root, relative)
    const info = await berth.fs.stat(targetPath)
    if (info?.kind !== "file") {
      throw new Error(`找不到源文件：${relative}`)
    }
    item.relative = relative
    item.name = fileNameOf(relative)
    item.path = join(space.project.root, relative)
    item.missing = false
    item.updatedAt = Date.now()
    await writeIndex(space, index)
    return { hasProject: true, root: space.root, items: sortItems(index.items) }
  }

  if (action === "remove") {
    const index = await readIndex(space)
    const next = index.items.filter((entry) => entry.id !== input?.id)
    index.items = next
    await writeIndex(space, index)
    return { hasProject: true, root: space.root, items: sortItems(index.items) }
  }

  if (action === "scanCandidates") {
    const index = await readIndex(space)
    const tracked = new Set(index.items.map((entry) => entry.relative))
    const relatives = await scanWorkspacePaths(space.root)
    const candidates = []
    for (let i = 0; i < relatives.length; i += 32) {
      await Promise.all(
        relatives.slice(i, i + 32).map(async (relative) => {
          if (tracked.has(relative)) return
          try {
            const info = await berth.fs.stat(join(space.root, relative))
            if (info?.kind !== "file") return
            candidates.push({
              relative,
              name: fileNameOf(relative),
              title: defaultTitleOf(relative),
              mtime: info.mtimeMs,
              size: info.size,
            })
          } catch {
            // 忽略
          }
        })
      )
    }
    candidates.sort(
      (a, b) => b.mtime - a.mtime || a.relative.localeCompare(b.relative)
    )
    return { hasProject: true, root: space.root, candidates }
  }

  throw new Error(`unknown gallery action: ${action}`)
}
