import { create, type StateCreator } from "zustand"
import type { FixActionKind } from "@/lib/types"
import type { PersistedPanelState } from "@/lib/workspace/panel-state-storage"

/** `info`：操作结果等普通提示，不把告警按钮标红。 */
export type AlertLevel = "error" | "warning" | "info"

/** 可序列化的修复动作（来自后端），或前端提示自带的回调。 */
export type AlertAction =
  | { label: string; kind: FixActionKind; payload: string }
  | { label: string; run: () => void }

export interface Alert {
  id: string
  level: AlertLevel
  message: string
  detail?: string
  actions?: AlertAction[]
  timestamp: number
  /** 等用户处理的事：用户清不掉、关不掉，也不因条数上限被挤掉，处理完由推送方撤掉。 */
  pending?: boolean
}

export type TaskStatus = "pending" | "running" | "completed" | "failed"

export interface Task {
  id: string
  label: string
  description?: string
  status: TaskStatus
  progress?: number
  error?: string
}

export const APP_UI_DEFAULTS = {
  sidebarWidth: 240,
  sidebarMinWidth: 180,
  sidebarMaxWidth: 900,
  sidebarOpen: true,
  auxPanelWidth: 480,
  auxPanelMinWidth: 360,
  auxPanelMaxWidth: 900,
  auxPanelOpen: true,
} as const

const MAX_ALERTS = 50
let alertSequence = 0

/** 超过上限时丢最早的普通提醒，待处理的不占名额。 */
function capAlerts(alerts: Alert[]): Alert[] {
  let excess = alerts.filter((alert) => !alert.pending).length - MAX_ALERTS
  if (excess <= 0) return alerts
  return alerts.filter((alert) => alert.pending || excess-- <= 0)
}

function clampWidth(width: number, minWidth: number) {
  return Math.max(minWidth, Math.min(APP_UI_DEFAULTS.auxPanelMaxWidth, width))
}

function clampSidebarWidth(width: number) {
  return Math.max(
    APP_UI_DEFAULTS.sidebarMinWidth,
    Math.min(APP_UI_DEFAULTS.sidebarMaxWidth, width)
  )
}

export interface AppUiStore {
  alerts: Alert[]
  tasks: Task[]
  focusRequest: number

  /** 手机布局（窗口窄于断点）；唯一写入方是 AppUiRuntime 的媒体查询订阅。 */
  mobileLayout: boolean
  /** 进入手机布局前桌面面板的开关，回到桌面时恢复。手机上侧栏、辅助面板都是盖住主区的抽屉。 */
  desktopPanels: { sidebarOpen: boolean; auxPanelOpen: boolean }
  setMobileLayout: (mobile: boolean) => void
  /** 手机软键盘弹出；唯一写入方是 useVisualViewportInsets。 */
  softKeyboardOpen: boolean
  setSoftKeyboardOpen: (open: boolean) => void

  sidebarOpen: boolean
  sidebarRestored: boolean
  sidebarWidth: number
  sidebarMinWidth: number
  sidebarMaxWidth: number

  auxPanelOpen: boolean
  auxPanelRestored: boolean
  auxPanelWidth: number
  auxPanelMinWidth: number
  auxPanelMaxWidth: number
  /** 手机上辅助面板是被侧栏挤掉的：侧栏关上时还原。 */
  auxDisplacedBySidebar: boolean
  pendingRevealPath: string | null

  pushAlert: (
    level: AlertLevel,
    message: string,
    detail?: string,
    actions?: AlertAction[]
  ) => string
  /**
   * 把 `prefix` 开头的待处理提醒同步成 `items`：新的加上，没了的撤掉，已在的不动。
   * 提醒过哪些只以 `alerts` 为准，推送方不另记。
   */
  syncPendingAlerts: (
    prefix: string,
    items: readonly Omit<Alert, "timestamp" | "pending">[]
  ) => void
  dismissAlert: (id: string) => void
  /** 清掉全部提醒，待处理的留下。 */
  clearAlerts: () => void

  addTask: (id: string, label: string, description?: string) => void
  updateTask: (
    id: string,
    update: Partial<Pick<Task, "status" | "progress" | "error">>
  ) => void
  removeTask: (id: string) => void
  clearCompletedTasks: () => void

  requestSearchFocus: () => void
  focusProjectFileSearch: (query: string) => void
  consumeProjectFileSearch: () => void

  toggleSidebar: () => void
  setSidebarWidth: (width: number) => void
  hydrateSidebar: (persisted: PersistedPanelState | null) => void

  toggleAuxPanel: () => void
  setAuxPanelOpen: (open: boolean) => void
  /** 手机上辅助面板 / 侧栏盖住主区：主区打开 tab 时收起它们；桌面并排，不动。 */
  revealMainArea: () => void
  setAuxPanelWidth: (width: number) => void
  setAuxPanelMinWidth: (minWidth: number) => void
  hydrateAuxPanel: (persisted: PersistedPanelState | null) => void
  revealInFileTree: (path: string) => void
  consumePendingRevealPath: () => void
  resetPendingReveal: () => void

  resetAppUi: () => void

  projectFileSearchQuery: string | null
  projectFileSearchRequest: number
}

const INITIAL_STATE = {
  alerts: [],
  tasks: [],
  focusRequest: 0,
  mobileLayout: false,
  softKeyboardOpen: false,
  desktopPanels: {
    sidebarOpen: APP_UI_DEFAULTS.sidebarOpen,
    auxPanelOpen: APP_UI_DEFAULTS.auxPanelOpen,
  },
  projectFileSearchQuery: null,
  projectFileSearchRequest: 0,
  sidebarOpen: APP_UI_DEFAULTS.sidebarOpen,
  sidebarRestored: false,
  sidebarWidth: APP_UI_DEFAULTS.sidebarWidth,
  sidebarMinWidth: APP_UI_DEFAULTS.sidebarMinWidth,
  sidebarMaxWidth: APP_UI_DEFAULTS.sidebarMaxWidth,
  auxPanelOpen: APP_UI_DEFAULTS.auxPanelOpen,
  auxPanelRestored: false,
  auxPanelWidth: APP_UI_DEFAULTS.auxPanelWidth,
  auxPanelMinWidth: APP_UI_DEFAULTS.auxPanelMinWidth,
  auxPanelMaxWidth: APP_UI_DEFAULTS.auxPanelMaxWidth,
  auxDisplacedBySidebar: false,
  pendingRevealPath: null,
} satisfies Omit<
  AppUiStore,
  | "pushAlert"
  | "syncPendingAlerts"
  | "dismissAlert"
  | "clearAlerts"
  | "addTask"
  | "updateTask"
  | "removeTask"
  | "clearCompletedTasks"
  | "requestSearchFocus"
  | "setMobileLayout"
  | "setSoftKeyboardOpen"
  | "toggleSidebar"
  | "setSidebarWidth"
  | "hydrateSidebar"
  | "toggleAuxPanel"
  | "setAuxPanelOpen"
  | "revealMainArea"
  | "setAuxPanelWidth"
  | "setAuxPanelMinWidth"
  | "hydrateAuxPanel"
  | "revealInFileTree"
  | "consumePendingRevealPath"
  | "resetPendingReveal"
  | "resetAppUi"
  | "focusProjectFileSearch"
  | "consumeProjectFileSearch"
>

/** 手机上侧栏与辅助面板互斥：任何更新后两个都开着，只留后打开的那个。
 * 被侧栏挤掉的辅助面板在侧栏关上时回来；`revealMainArea` 清掉标记，去主区。 */
const mobileExclusivePanels =
  (creator: StateCreator<AppUiStore>): StateCreator<AppUiStore> =>
  (set, get, api) =>
    creator(
      ((partial: Parameters<typeof set>[0]) =>
        set((state) => {
          const next = {
            ...state,
            ...(typeof partial === "function" ? partial(state) : partial),
          }
          if (!next.mobileLayout)
            return { ...next, auxDisplacedBySidebar: false }
          if (next.sidebarOpen && next.auxPanelOpen)
            return state.auxPanelOpen
              ? { ...next, auxPanelOpen: false, auxDisplacedBySidebar: true }
              : { ...next, sidebarOpen: false, auxDisplacedBySidebar: false }
          if (next.auxDisplacedBySidebar && !next.sidebarOpen)
            return { ...next, auxPanelOpen: true, auxDisplacedBySidebar: false }
          return next
        })) as typeof set,
      get,
      api
    )

const appUiState: StateCreator<AppUiStore> = (set, get) => ({
  ...INITIAL_STATE,

  setMobileLayout: (mobile) => {
    const state = get()
    if (state.mobileLayout === mobile) return
    if (mobile)
      set({
        mobileLayout: true,
        desktopPanels: {
          sidebarOpen: state.sidebarOpen,
          auxPanelOpen: state.auxPanelOpen,
        },
        sidebarOpen: false,
        auxPanelOpen: false,
      })
    else set({ mobileLayout: false, ...state.desktopPanels })
  },

  setSoftKeyboardOpen: (open) => {
    if (get().softKeyboardOpen !== open) set({ softKeyboardOpen: open })
  },

  pushAlert: (level, message, detail, actions) => {
    const now = Date.now()
    const alert: Alert = {
      id: `alert-${++alertSequence}-${now}`,
      level,
      message,
      detail,
      actions,
      timestamp: now,
    }
    set((state) => ({
      alerts: capAlerts([...state.alerts, alert]),
    }))
    return alert.id
  },
  syncPendingAlerts: (prefix, items) =>
    set((state) => {
      const wanted = new Set(items.map((item) => item.id))
      const kept = state.alerts.filter(
        (alert) => !alert.id.startsWith(prefix) || wanted.has(alert.id)
      )
      const present = new Set(kept.map((alert) => alert.id))
      const added = items
        .filter((item) => !present.has(item.id))
        .map((item) => ({ ...item, pending: true, timestamp: Date.now() }))
      if (added.length === 0 && kept.length === state.alerts.length) return {}
      return { alerts: capAlerts([...kept, ...added]) }
    }),
  dismissAlert: (id) =>
    set((state) => ({
      alerts: state.alerts.filter((alert) => alert.id !== id),
    })),
  clearAlerts: () =>
    set((state) => ({ alerts: state.alerts.filter((alert) => alert.pending) })),

  addTask: (id, label, description) =>
    set((state) => ({
      tasks: [
        ...state.tasks,
        { id, label, description, status: "pending" as const },
      ],
    })),
  updateTask: (id, update) => {
    if (update.status === "completed" || update.status === "failed") {
      set((state) => ({
        tasks: state.tasks.filter((task) => task.id !== id),
      }))
      return
    }
    set((state) => ({
      tasks: state.tasks.map((task) =>
        task.id === id ? { ...task, ...update } : task
      ),
    }))
  },
  removeTask: (id) =>
    set((state) => ({ tasks: state.tasks.filter((task) => task.id !== id) })),
  clearCompletedTasks: () =>
    set((state) => ({
      tasks: state.tasks.filter(
        (task) => task.status !== "completed" && task.status !== "failed"
      ),
    })),

  requestSearchFocus: () =>
    set((state) => ({ focusRequest: state.focusRequest + 1 })),
  focusProjectFileSearch: (query: string) =>
    set((state) => ({
      sidebarOpen: true,
      projectFileSearchQuery: query,
      projectFileSearchRequest: state.projectFileSearchRequest + 1,
    })),
  consumeProjectFileSearch: () =>
    set({
      projectFileSearchQuery: null,
    }),

  toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),
  setSidebarWidth: (width) => set({ sidebarWidth: clampSidebarWidth(width) }),
  hydrateSidebar: (persisted) =>
    set((state) => {
      const open = persisted?.isOpen ?? APP_UI_DEFAULTS.sidebarOpen
      return {
        sidebarOpen: !state.mobileLayout && open,
        desktopPanels: { ...state.desktopPanels, sidebarOpen: open },
        sidebarWidth: clampSidebarWidth(
          persisted?.width ?? APP_UI_DEFAULTS.sidebarWidth
        ),
        sidebarRestored: true,
      }
    }),

  toggleAuxPanel: () =>
    set((state) => ({
      auxPanelOpen: !state.auxPanelOpen,
    })),
  setAuxPanelOpen: (open) =>
    set({
      auxPanelOpen: open,
    }),
  revealMainArea: () => {
    if (!get().mobileLayout) return
    set({
      auxPanelOpen: false,
      sidebarOpen: false,
      auxDisplacedBySidebar: false,
    })
  },
  setAuxPanelWidth: (width) =>
    set((state) => ({
      auxPanelWidth: clampWidth(width, state.auxPanelMinWidth),
    })),
  setAuxPanelMinWidth: (minWidth) =>
    set((state) => ({
      auxPanelMinWidth: minWidth,
      auxPanelWidth: clampWidth(state.auxPanelWidth, minWidth),
    })),
  hydrateAuxPanel: (persisted) =>
    set((state) => {
      const open = persisted?.isOpen ?? APP_UI_DEFAULTS.auxPanelOpen
      return {
        auxPanelOpen: !state.mobileLayout && open,
        desktopPanels: { ...state.desktopPanels, auxPanelOpen: open },
        auxPanelWidth: clampWidth(
          persisted?.width ?? APP_UI_DEFAULTS.auxPanelWidth,
          state.auxPanelMinWidth
        ),
        auxPanelRestored: true,
      }
    }),
  // The sidebar switches to the files view while a reveal is pending.
  revealInFileTree: (path) =>
    set({ pendingRevealPath: path, sidebarOpen: true }),
  consumePendingRevealPath: () => set({ pendingRevealPath: null }),
  resetPendingReveal: () => set({ pendingRevealPath: null }),

  resetAppUi: () => set({ ...INITIAL_STATE }),
})

export const useAppUiStore = create<AppUiStore>()(
  mobileExclusivePanels(appUiState)
)
