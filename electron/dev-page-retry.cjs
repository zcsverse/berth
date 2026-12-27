"use strict"

const RETRY_MS = 3000

/**
 * 开发版主窗口拿到 4xx/5xx（next dev 刚启动或路由缓存坏了）时，隔几秒重新打开，直到正常。
 * 不重来的话窗口会一直停在 404 页：内置浏览器的网页由这个窗口建，远程页面也就都打不开。
 */
function retryFailedDevPage(win, targetUrl, retryMs = RETRY_MS) {
  let timer = null
  win.webContents.on("did-navigate", (_event, url, status) => {
    clearTimeout(timer)
    if (!(status >= 400)) return
    process.stderr.write(
      `[electron] ${url} 返回 ${status}，${retryMs}ms 后重新打开\n`
    )
    timer = setTimeout(() => {
      if (!win.isDestroyed()) win.loadURL(targetUrl).catch(() => undefined)
    }, retryMs)
  })
  win.once("closed", () => clearTimeout(timer))
}

module.exports = { retryFailedDevPage }
