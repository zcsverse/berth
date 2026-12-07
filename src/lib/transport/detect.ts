export type TransportEnvironment = "tauri" | "unsupported"

export function detectEnvironment(): TransportEnvironment {
  if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
    return "tauri"
  }
  return "unsupported"
}

/** 经 tailnet 用浏览器打开（宿主注入的 shim 打的标记）：链路慢，后台轮询要放缓。 */
export function isRemoteBrowser(): boolean {
  return typeof window !== "undefined" && "__BERTH_REMOTE__" in window
}

/** 连接的宿主是无头模式（`berth serve` / `berth-gui --headless`），不具备桌面更新器、托盘与窗口能力。 */
export function isHeadlessHost(): boolean {
  return (
    typeof window !== "undefined" &&
    (window as { __BERTH_HOST_HEADLESS__?: boolean })
      .__BERTH_HOST_HEADLESS__ === true
  )
}

export function assertTauriEnvironment(): void {
  if (detectEnvironment() !== "tauri") {
    throw new Error(
      "Berth requires the desktop app runtime. Browser/web mode is no longer supported."
    )
  }
}
