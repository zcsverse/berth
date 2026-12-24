import { existsSync, readdirSync, watch } from "node:fs"
import { join } from "node:path"

const SKIPPED_DIRS = new Set(["target", "node_modules", ".git"])

/**
 * 监听源码目录，合并连续保存后串行执行 `onChange(变更文件列表)`；执行期间的新改动结束后补跑一次。
 *
 * 逐目录监听而不用 `fs.watch` 的 `recursive`：后者在 Linux 上按文件挂监听，文件被
 * 「写临时文件再改名」替换一次后（多数编辑器与 Agent 的保存方式）就再也收不到改动。
 */
export function watchSources(
  root,
  { match, onChange, recursive = true, debounceMs = 1000 }
) {
  const watchers = new Map()
  const changed = new Set()
  let timer = null
  let running = false
  let closed = false

  const schedule = () => {
    clearTimeout(timer)
    if (!closed) timer = setTimeout(run, debounceMs)
  }

  async function run() {
    if (running || closed || changed.size === 0) return
    const files = [...changed]
    changed.clear()
    running = true
    try {
      await onChange(files)
    } catch (error) {
      console.error("[electron-dev]", error)
    } finally {
      running = false
      if (changed.size > 0) schedule()
    }
  }

  const note = (file) => {
    if (!match(file)) return
    changed.add(file)
    schedule()
  }

  const unwatch = (dir) => {
    watchers.get(dir)?.close()
    watchers.delete(dir)
  }

  // `isNew`：运行中才出现的目录，挂上监听前里面可能已经有文件
  const addDir = (dir, isNew) => {
    if (closed) return
    unwatch(dir)
    let entries
    try {
      const watcher = watch(dir, (event, name) => {
        if (!name) return
        const path = join(dir, String(name))
        if (recursive && !SKIPPED_DIRS.has(String(name)) && isDir(path)) {
          if (event === "rename") addDir(path, true)
          return
        }
        note(path)
      })
      watcher.on("error", () => unwatch(dir))
      watchers.set(dir, watcher)
      entries = readdirSync(dir, { withFileTypes: true })
    } catch (error) {
      unwatch(dir)
      // 目录刚建又被删是正常的；其余（如监听数用尽）要让人看见
      if (existsSync(dir))
        console.error(`[electron-dev] 无法监听 ${dir}: ${error.message}`)
      return
    }
    for (const entry of entries) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) {
        if (recursive && !SKIPPED_DIRS.has(entry.name)) addDir(path, isNew)
      } else if (isNew) note(path)
    }
  }

  addDir(root, false)

  return () => {
    closed = true
    clearTimeout(timer)
    for (const dir of [...watchers.keys()]) unwatch(dir)
  }
}

function isDir(path) {
  try {
    readdirSync(path)
    return true
  } catch {
    return false
  }
}
