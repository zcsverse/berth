import { create } from "zustand"
import { isRemoteBrowser } from "./detect"

/** 远程轻量模式偏好（仅存当前浏览器，不影响宿主机全局配置）。 */
export const REMOTE_LITE_STORAGE_KEY = "berth.remoteLiteMode"

function readStoredPreference(): boolean {
  if (typeof window === "undefined") return true
  try {
    const raw = window.localStorage.getItem(REMOTE_LITE_STORAGE_KEY)
    if (raw === "off") return false
    if (raw === "on") return true
  } catch {
    // 隐私模式或存储受限时默认开启轻量模式
  }
  return true
}

interface RemoteLiteState {
  /** 用户在远程浏览器中的轻量模式偏好（默认开启）。 */
  enabled: boolean
  setEnabled: (enabled: boolean) => void
  /** 仅用于测试重置存储态。 */
  syncFromStorage: () => void
}

export const useRemoteLiteStore = create<RemoteLiteState>((set) => ({
  enabled: readStoredPreference(),
  setEnabled: (enabled) => {
    try {
      if (typeof window !== "undefined") {
        window.localStorage.setItem(
          REMOTE_LITE_STORAGE_KEY,
          enabled ? "on" : "off"
        )
      }
    } catch {
      // 存储不可用时仅更新当前会话内存态
    }
    set({ enabled })
  },
  syncFromStorage: () => {
    set({ enabled: readStoredPreference() })
  },
}))

/** 非 React 场景判定当前是否处于远程轻量模式：本地桌面端恒为 false。 */
export function isRemoteLiteMode(): boolean {
  if (!isRemoteBrowser()) return false
  return useRemoteLiteStore.getState().enabled
}

/** React 组件订阅远程轻量模式状态：本地桌面端恒为 false。 */
export function useRemoteLiteMode(): boolean {
  const enabled = useRemoteLiteStore((s) => s.enabled)
  return isRemoteBrowser() && enabled
}

/** 切换远程轻量模式（仅在远程浏览器下生效）。 */
export function setRemoteLiteMode(enabled: boolean): void {
  useRemoteLiteStore.getState().setEnabled(enabled)
}
