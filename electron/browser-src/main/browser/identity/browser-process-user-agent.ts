import { app } from "electron"

const CHROMIUM_ENGINE_COMMENT = "(KHTML, like Gecko)"

// Require the engine comment so app-token stripping cannot consume OS/engine tokens.
// App names may contain spaces; keep stripping within the gap before Chrome/.
export function stripAppToken(userAgent: string): string {
  if (!userAgent.includes(CHROMIUM_ENGINE_COMMENT)) {
    return userAgent
  }
  return userAgent.replace(/(\)\s+)(?:[^)\s]+\s+)*?(Chrome\/)/, "$1$2")
}

/**
 * 去掉标识里的应用名（WhatsApp 等网站不认带陌生应用名的标识），保留 Electron：
 * Google 拒绝的是冒充其他浏览器的标识。须在 Electron ready 之前调用，会话与 worker 才会继承。
 */
export function initializeBrowserProcessUserAgent(): void {
  if (app.isReady()) {
    throw new Error(
      "Browser process user agent must be initialized before Electron readiness"
    )
  }
  app.userAgentFallback = stripAppToken(app.userAgentFallback)
}
