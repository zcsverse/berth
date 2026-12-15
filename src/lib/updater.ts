import { toErrorMessage } from "./app-error"
import { getTransport } from "./transport"
import { getElectronBridge } from "./desktop/platform"

// 桌面端更新由 Electron 主进程经 window.berthDesktop 提供，非 Electron 环境返回安全兜底值。
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Update = any

export interface AppUpdateCheckResult {
  currentVersion: string
  update: Update | null
}

// ─── Backend-owned update lifecycle ────────────────────────────────────────
//
// The Electron main process (electron-updater, `createUpdateController` in
// `electron/native-capabilities.cjs`) is the single source of truth for an
// in-flight/completed update. The UI subscribes to `app_update_state` and
// re-syncs from a snapshot on mount, so progress survives navigating between
// settings pages, closing the page, or a reload.
// Mirrors `DesktopUpdateState` in `electron/contracts.d.ts`.

export type AppUpdateLifecycle =
  | "idle"
  | "downloading"
  | "installing"
  | "ready_to_restart"
  | "restarting"
  | "error"

export interface AppUpdateState {
  /** Monotonic; keep only the highest-seq snapshot/event seen. */
  seq: number
  status: AppUpdateLifecycle
  /** Bytes downloaded so far (downloading only). */
  downloaded?: number
  /** Total bytes from Content-Length, if known. */
  total?: number | null
  /** Target version, once known. */
  version?: string
  /** Raw error message (error only); classify via {@link normalizeAppUpdateError}. */
  error?: string
}

/** Snapshot of the current update state. Call on mount to recover an
 * in-flight download the UI would otherwise have lost. */
export function getAppUpdateState(): Promise<AppUpdateState> {
  return getTransport().call<AppUpdateState>("app_update_state")
}

/** Subscribe to live update-state transitions (download progress, ready,
 * error, restarting). Arm this BEFORE the snapshot fetch so no event is
 * missed. */
export function subscribeAppUpdateState(
  handler: (state: AppUpdateState) => void
): Promise<() => void> {
  return getTransport().subscribe<AppUpdateState>("app_update_state", handler)
}

/** Begin (or attach to) the download+install. Returns immediately with the
 * current snapshot; progress arrives via {@link subscribeAppUpdateState}. The
 * download runs detached in the backend, so it is not bound to this call's
 * lifetime. */
export function startAppUpdate(): Promise<AppUpdateState> {
  return getTransport().call<AppUpdateState>("perform_app_update")
}

/** Relaunch into the freshly-installed bytes. */
export function restartApp(): Promise<void> {
  return getTransport().call("restart_app")
}

export type AppUpdateErrorKind =
  | "source_unreachable"
  | "network"
  | "download_failed"
  | "install_failed"
  | "unknown"

export interface AppUpdateErrorInfo {
  kind: AppUpdateErrorKind
  rawMessage: string
}

export async function getCurrentAppVersion(): Promise<string> {
  try {
    const electronBridge = getElectronBridge()
    if (electronBridge) {
      return await electronBridge.getVersion()
    }
    return "unknown"
  } catch {
    return "unknown"
  }
}

export async function checkAppUpdate(): Promise<AppUpdateCheckResult> {
  const electronBridge = getElectronBridge()
  if (electronBridge) {
    const [currentVersion, state] = await Promise.all([
      electronBridge.getVersion(),
      electronBridge.update?.check
        ? electronBridge.update.check()
        : Promise.resolve({ status: "idle" as const }),
    ])
    const update =
      state.status === "available" || state.status === "downloaded"
        ? {
            version: state.version ?? currentVersion,
            currentVersion,
            downloadAndInstall: async () => {
              await electronBridge.update?.perform()
            },
            close: async () => {},
          }
        : null
    return { currentVersion, update }
  }
  return { currentVersion: "unknown", update: null }
}

export async function relaunchApp(): Promise<void> {
  const electronBridge = getElectronBridge()
  if (!electronBridge) return
  if (typeof electronBridge.relaunch === "function") {
    await electronBridge.relaunch()
  } else if (typeof electronBridge.update?.restart === "function") {
    await electronBridge.update.restart()
  }
}

export async function closeAppUpdate(
  update: NonNullable<Update>
): Promise<void> {
  if (typeof update?.close !== "function") return
  await update.close()
}

export function normalizeAppUpdateError(error: unknown): AppUpdateErrorInfo {
  const rawMessage = toErrorMessage(error)
  const normalized = rawMessage.toLowerCase()

  // 文本取自 electron-updater（GitHub 源）与 Chromium net 错误；断网时 electron-updater 会把
  // `net::ERR_*` 包进 "Unable to find latest version" 里，所以网络判断在前。
  if (
    normalized.includes("net::err_") ||
    normalized.includes("network") ||
    normalized.includes("timed out") ||
    normalized.includes("enotfound") ||
    normalized.includes("econnrefused") ||
    normalized.includes("econnreset")
  ) {
    return { kind: "network", rawMessage }
  }

  if (
    normalized.includes("unable to find latest version") ||
    normalized.includes("no published versions") ||
    normalized.includes("cannot parse releases feed") ||
    normalized.includes("in the latest release artifacts") ||
    normalized.includes("update info")
  ) {
    return { kind: "source_unreachable", rawMessage }
  }

  if (
    normalized.includes("download") ||
    normalized.includes("checksum") ||
    normalized.includes("content-length")
  ) {
    return { kind: "download_failed", rawMessage }
  }

  if (
    normalized.includes("install") ||
    normalized.includes("installer") ||
    normalized.includes("permission denied")
  ) {
    return { kind: "install_failed", rawMessage }
  }

  return { kind: "unknown", rawMessage }
}
