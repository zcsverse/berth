/** xterm 前端历史的默认容量；daemon 权威历史由后端单独管理。 */
export const DEFAULT_TERMINAL_SCROLLBACK = 5_000

/** xterm 前端 scrollback 允许的最大容量。 */
export const MAX_TERMINAL_SCROLLBACK = 50_000

/** 后端 resize 接受的最大网格（`src-tauri/src/terminal/validation.rs` 的 `clamp_grid`）；
 * 前端按同样上限测量，xterm 与 PTY 尺寸始终一致。 */
export const MAX_TERMINAL_ROWS = 200
export const MAX_TERMINAL_COLS = 500

/**
 * 终端里识别网址：xterm web-links 的默认规则，另把全角标点（U+3000–303F、U+FF00–FFEF）当作网址结束，
 * 否则「https://a.b/c，后面的中文」会整段连进链接。
 */
export const TERMINAL_URL_REGEX =
  /(https?|HTTPS?):[/]{2}[^\s"'!*(){}|\\^<>`\u3000-\u303f\uff00-\uffef]*[^\s"':,.!?{}|\\^~[\]`()<>\u3000-\u303f\uff00-\uffef]/
