"use strict"

const fs = require("node:fs")
const path = require("node:path")

const FILE_RE = /^renderer\.\d{4}-\d{2}-\d{2}\.log$/
const MAX_MESSAGE = 4000
const MAX_DAY_BYTES = 10 * 1024 * 1024
const REPEAT_WINDOW_MS = 10 * 60 * 1000
const MAX_TRACKED = 500

/**
 * 主窗口 warning / error 级 console 消息按天（UTC，与宿主 tracing 轮转一致）落盘到
 * `<logsDir>/renderer.YYYY-MM-DD.log`，设置 → 日志页直接可见。
 * 宿主轮转只清理自己前缀的文件，所以每天首次打开时这里自己保留最新 `keep` 个。
 * 同一条消息 10 分钟内只记第一次（中间夹着别的也算），过后再出现、换天或关闭时补一行重复次数（#31）。
 * 单天写满 `maxDayBytes` 留一行标记后停写到次日（#20）。总大小由宿主换天时统一清理（`logging/init.rs`）。
 * ponytail: 宿主握手前（getDir 为空）的消息直接丢弃，早期启动报错仍看 G1 状态快照。
 */
function createRendererLog({
  getDir,
  keep = 30,
  maxDayBytes = MAX_DAY_BYTES,
  now = () => new Date(),
}) {
  let stream = null
  let openKey = ""
  let bytes = 0
  /** 消息正文 → 上次落盘时间与之后略去的次数。 */
  const recent = new Map()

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
    if (stream) flushRepeats(stream, now().toISOString())
    stream?.end()
    stream = null
    openKey = key
    recent.clear()
    try {
      fs.mkdirSync(dir, { recursive: true })
      const name = `renderer.${day}.log`
      prune(dir, name)
      const file = path.join(dir, name)
      // 重启后接着算当天已写的量
      bytes = fs.existsSync(file) ? fs.statSync(file).size : 0
      stream = fs.createWriteStream(file, { flags: "a" })
      stream.on("error", () => {
        stream = null
      })
    } catch {
      stream = null
    }
    return stream
  }

  function emit(out, line) {
    if (bytes >= maxDayBytes) return
    const len = Buffer.byteLength(line)
    if (bytes + len >= maxDayBytes)
      line = `${now().toISOString()} … 当天渲染日志已达上限，停写到次日\n`
    bytes += len
    out.write(line)
  }

  function emitRepeats(out, stamp, body, repeats) {
    if (repeats > 0)
      emit(out, `${stamp} … 重复 ${repeats} 次：${body.slice(0, 200)}\n`)
  }

  function flushRepeats(out, stamp) {
    for (const [body, { repeats }] of recent)
      emitRepeats(out, stamp, body, repeats)
    recent.clear()
  }

  return {
    /** details 即 Electron 35 `console-message` 的事件参数（level/message/sourceId/lineNumber）。 */
    write(details) {
      const level = details?.level
      if (level !== "warning" && level !== "error") return
      // Chromium 对每个非 2xx 请求打的网络噪音：业务错误走 422，宿主日志已按错误码分级记过
      if (String(details.message ?? "").startsWith("Failed to load resource:"))
        return
      const dir = getDir()
      if (!dir) return
      const at = now()
      const out = ensureStream(dir, at.toISOString().slice(0, 10))
      if (!out) return
      // 一条记录一行：堆栈里的换行转义成字面 \n，按行 grep / 解析不被拆散
      const text = String(details.message ?? "")
        .slice(0, MAX_MESSAGE)
        .replace(/\r?\n/g, "\\n")
      const where = details.sourceId
        ? ` (${details.sourceId}:${details.lineNumber ?? 0})`
        : ""
      const body = `${level.toUpperCase()} ${text}${where}`
      const stamp = at.toISOString()
      const seen = recent.get(body)
      if (seen && at - seen.at < REPEAT_WINDOW_MS) {
        seen.repeats += 1
        return
      }
      if (seen) emitRepeats(out, stamp, body, seen.repeats)
      else if (recent.size >= MAX_TRACKED) flushRepeats(out, stamp)
      recent.set(body, { at, repeats: 0 })
      emit(out, `${stamp} ${body}\n`)
    },
    close() {
      if (stream) flushRepeats(stream, now().toISOString())
      stream?.end()
      stream = null
      openKey = ""
    },
  }
}

module.exports = { createRendererLog }
