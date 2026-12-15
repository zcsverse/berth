/** xterm 前端历史的默认容量；daemon 权威历史由后端单独管理。 */
export const DEFAULT_TERMINAL_SCROLLBACK = 5_000

/** 后台隐藏终端的紧凑 scrollback 上限，避免多终端长时间输出撑爆主页面 Renderer 内存。 */
export const HIDDEN_TERMINAL_SCROLLBACK = 1_000

/** xterm 前端 scrollback 允许的最大容量。 */
export const MAX_TERMINAL_SCROLLBACK = 50_000

/** 按终端可见性计算安全的 xterm scrollback 上限。 */
export function resolveTerminalScrollback(
  visible: boolean,
  requested: number = DEFAULT_TERMINAL_SCROLLBACK
): number {
  const normalized = Number.isFinite(requested)
    ? Math.max(0, Math.min(MAX_TERMINAL_SCROLLBACK, Math.floor(requested)))
    : DEFAULT_TERMINAL_SCROLLBACK
  return visible ? normalized : Math.min(normalized, HIDDEN_TERMINAL_SCROLLBACK)
}

/** 后端 resize 接受的最大网格（`src-tauri/core/berth-core/src/terminal/validation.rs` 的 `clamp_grid`）；
 * 前端按同样上限测量，xterm 与 PTY 尺寸始终一致。 */
export const MAX_TERMINAL_ROWS = 200
export const MAX_TERMINAL_COLS = 500

/**
 * 终端里识别网址：xterm web-links 的默认规则，另把全角标点（U+3000–303F、U+FF00–FFEF）当作网址结束，
 * 否则「https://a.b/c，后面的中文」会整段连进链接。
 */
export const TERMINAL_URL_REGEX =
  /(https?|HTTPS?):[/]{2}[^\s"'!*(){}|\\^<>`\u3000-\u303f\uff00-\uffef]*[^\s"':,.!?{}|\\^~[\]`()<>\u3000-\u303f\uff00-\uffef]/
