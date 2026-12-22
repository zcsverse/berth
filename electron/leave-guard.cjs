"use strict"

const LABELS = {
  zh: {
    message: "有文件尚未保存，仍要离开吗？",
    leave: "放弃更改并离开",
    cancel: "取消",
  },
  en: {
    message: "Some files have unsaved changes. Leave anyway?",
    leave: "Discard and Leave",
    cancel: "Cancel",
  },
}

// 页面卡死时不能让退出一直等
const PROBE_TIMEOUT_MS = 2_000

/**
 * 主窗口重载 / 退出 / 重启前的未保存确认。
 *
 * Electron 不为 `beforeunload` 弹框，页面一拦就静默取消卸载。「有没有未保存」仍只由页面的
 * beforeunload 处理器判断：停宿主之前先派发一次同名事件问它；没经过这一步的卸载
 * （无托盘平台直接关窗、页面自己 reload）由 `will-prevent-unload` 接住再问。
 */
function createLeaveGuard({
  getWindow,
  showWindow,
  dialog,
  getLocale,
  probeTimeoutMs = PROBE_TIMEOUT_MS,
}) {
  let confirmed = false

  const ask = (win) => {
    // 窗口可能正藏在托盘里
    showWindow()
    const zh = String(getLocale?.() ?? "")
      .toLowerCase()
      .startsWith("zh")
    const labels = zh ? LABELS.zh : LABELS.en
    return (
      dialog.showMessageBoxSync(win, {
        type: "question",
        title: "Berth",
        message: labels.message,
        buttons: [labels.cancel, labels.leave],
        defaultId: 0,
        cancelId: 0,
      }) === 1
    )
  }

  const hasUnsaved = async (wc) => {
    if (wc.isDestroyed() || wc.isCrashed()) return false
    let timer
    try {
      return await Promise.race([
        wc.executeJavaScript(
          `!window.dispatchEvent(new Event("beforeunload", { cancelable: true }))`
        ),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), probeTimeoutMs)
        }),
      ])
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    /** 可以离开时返回 true；用户取消返回 false。确认过一次，随后的卸载不再问。 */
    async confirmLeave() {
      if (confirmed) return true
      const win = getWindow()
      if (!win || win.isDestroyed()) return true
      if (!(await hasUnsaved(win.webContents))) return true
      if (win.isDestroyed()) return true
      confirmed = ask(win)
      return confirmed
    },
    /** `onCancel`：用户取消了卸载（退出流程据此复位）。 */
    attach(win, { onCancel } = {}) {
      win.webContents.on("will-prevent-unload", (event) => {
        // preventDefault = 忽略页面的拦截，继续卸载
        if (confirmed || ask(win)) event.preventDefault()
        else onCancel?.()
      })
      // 重载完成是新页面，之前的确认作废
      win.webContents.on("did-navigate", () => {
        confirmed = false
      })
    },
  }
}

module.exports = { createLeaveGuard }
