"use strict"

const fs = require("node:fs")
const path = require("node:path")

const FILE_RE = /^renderer\.\d{4}-\d{2}-\d{2}\.log$/
const MAX_MESSAGE = 4000

/**
 * 主窗口 warning / error 级 console 消息按天（UTC，与宿主 tracing 轮转一致）落盘到
 * `<logsDir>/renderer.YYYY-MM-DD.log`，设置 → 日志页直接可见。
 * 宿主轮转只清理自己前缀的文件，所以每天首次打开时这里自己保留最新 `keep` 个。
 * ponytail: 宿主握手前（getDir 为空）的消息直接丢弃，早期启动报错仍看 G1 状态快照。
 */
function createRendererLog({ getDir, keep = 30, now = () => new Date() }) {
  let stream = null
  let openKey = ""

  // 当天文件算在 keep 里：其余文件只留最新 keep-1 个
  function prune(dir, current) {
    try {
      const files = fs
        .readdirSync(dir)
        .filter((f) => FILE_RE.test(f) && f !== current)
        .sort()
      for (const f of files.slice(0, Math.max(0, files.length - (keep - 1)))) {
        fs.rmSync(path.join(dir, f), { force: true })
      }
    } catch {
      // 清理失败不影响写日志
    }
  }

  function ensureStream(dir, day) {
    const key = `${dir}\u0000${day}`
    if (stream && openKey === key) return stream
    stream?.end()
    stream = null
    openKey = key
    try {
      fs.mkdirSync(dir, { recursive: true })
      const name = `renderer.${day}.log`
      prune(dir, name)
      stream = fs.createWriteStream(path.join(dir, name), {
        flags: "a",
      })
      stream.on("error", () => {
        stream = null
      })
    } catch {
      stream = null
    }
    return stream
  }

  return {
    /** details 即 Electron 35 `console-message` 的事件参数（level/message/sourceId/lineNumber）。 */
    write(details) {
      const level = details?.level
      if (level !== "warning" && level !== "error") return
      const dir = getDir()
      if (!dir) return
      const at = now()
      const out = ensureStream(dir, at.toISOString().slice(0, 10))
      if (!out) return
      const text = String(details.message ?? "").slice(0, MAX_MESSAGE)
      const where = details.sourceId
        ? ` (${details.sourceId}:${details.lineNumber ?? 0})`
        : ""
      out.write(`${at.toISOString()} ${level.toUpperCase()} ${text}${where}\n`)
    },
    close() {
      stream?.end()
      stream = null
      openKey = ""
    },
  }
}

module.exports = { createRendererLog }
