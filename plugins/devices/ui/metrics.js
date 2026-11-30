// 监控页的纯计算：速率、环形缓冲、折线、阈值。不读 DOM、不发请求。

/**
 * 相邻两次累计字节算出每秒速率。时间差 ≤ 0 或计数回绕则丢弃这一点。
 * @param {{ at: number, rx: number, tx: number } | null} prev
 * @param {{ at: number, rx: number, tx: number }} next
 * @returns {{ rx: number, tx: number } | null}
 */
export function rates(prev, next) {
  if (!prev) return null
  const dt = next.at - prev.at
  if (!(dt > 0) || next.rx < prev.rx || next.tx < prev.tx) return null
  return {
    rx: ((next.rx - prev.rx) * 1000) / dt,
    tx: ((next.tx - prev.tx) * 1000) / dt,
  }
}

/**
 * 环形缓冲：超过 cap 丢掉最旧的。
 * @param {number[]} buf
 * @param {number} item
 * @param {number} cap
 */
export function pushRing(buf, item, cap) {
  buf.push(item)
  if (buf.length > cap) buf.splice(0, buf.length - cap)
  return buf
}

/**
 * SVG polyline 的 points。`max` 缺省为数据最大值（至少 1）。
 * @param {number[]} values
 * @param {number} width
 * @param {number} height
 * @param {number} [max]
 */
export function polyline(values, width, height, max) {
  if (values.length === 0) return ""
  const top = max ?? Math.max(...values, 1)
  const span = Math.max(top, 1)
  const step = values.length === 1 ? 0 : width / (values.length - 1)
  return values
    .map((value, index) => {
      const x = (index * step).toFixed(1)
      const y = (height - (Math.min(value, span) / span) * height).toFixed(1)
      return `${x},${y}`
    })
    .join(" ")
}

/** ≥ 90 危险，≥ 80 警示，否则正常。 @param {number | null | undefined} percent */
export function tone(percent) {
  if (percent == null || Number.isNaN(percent)) return "ok"
  if (percent >= 90) return "danger"
  if (percent >= 80) return "warn"
  return "ok"
}
