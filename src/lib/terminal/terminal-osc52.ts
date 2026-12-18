import type { Terminal } from "@xterm/xterm"

/**
 * 解析 OSC 52 负载 `<选择区>;<base64>`，返回要写入剪贴板的文本。
 * 读剪贴板（`?`）一律拒绝；空负载（清剪贴板）与非法 base64 忽略。
 */
export function decodeOsc52(data: string): string | null {
  const sep = data.indexOf(";")
  if (sep < 0) return null
  const payload = data.slice(sep + 1)
  if (!payload || payload === "?") return null
  try {
    const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0))
    return new TextDecoder().decode(bytes)
  } catch {
    return null
  }
}

/**
 * TUI（Claude Code、vim、tmux）松开鼠标时用 OSC 52 复制；xterm 默认丢弃，这里接到系统剪贴板。
 * 只在终端处于激活态时写，避免后台进程悄悄改写剪贴板。终端 dispose 时处理器随之释放。
 */
export function bindTerminalOsc52(
  term: Pick<Terminal, "parser">,
  opts: { canWrite: () => boolean; write: (text: string) => unknown }
): void {
  term.parser.registerOscHandler(52, (data) => {
    const text = decodeOsc52(data)
    if (text !== null && opts.canWrite()) void opts.write(text)
    return true
  })
}
