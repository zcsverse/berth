// HTML 通过 `<meta>` 声明统一 CSP，开发态与生产态同一份策略（开发态也执行，漏放开的能在 dev 里暴露）：
// - `http://127.0.0.1:*` 允许 Electron 桌面壳（berth-app://app）访问本地 Rust 宿主（berth-desktop-host）；
// - `ws: wss:` 兼容远程浏览器（LAN/Tailscale 非 localhost Origin），也覆盖 Next dev 的 HMR WebSocket；
// - `'wasm-unsafe-eval'` 供 Shiki Oniguruma 引擎编译 WASM。
// 唯一差异：开发态 `script-src` 额外放开 `'unsafe-eval'`（Next dev / React Refresh 需要）。
export function appCsp(isDev: boolean): string {
  return [
    "default-src 'self' http://localhost:* http://127.0.0.1:*",
    `script-src 'self'${isDev ? " 'unsafe-eval'" : ""} 'unsafe-inline' 'wasm-unsafe-eval' blob: http://localhost:* http://127.0.0.1:*`,
    "style-src 'self' 'unsafe-inline' http://localhost:* http://127.0.0.1:*",
    "font-src 'self' data: http://localhost:* http://127.0.0.1:*",
    "img-src 'self' data: blob: https: http://localhost:* http://127.0.0.1:*",
    "media-src 'self' data: blob: http://localhost:* http://127.0.0.1:*",
    "connect-src 'self' https://github.com https://api.github.com https://*.githubusercontent.com http://localhost:* http://127.0.0.1:* ws: wss:",
    "frame-src 'self' https: http://localhost:* http://127.0.0.1:*",
  ].join("; ")
}
