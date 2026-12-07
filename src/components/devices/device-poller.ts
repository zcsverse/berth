/** 正常设备轮询间隔（毫秒，本机桌面端）。 */
export const NORMAL_POLL_MS = 3_000

/** 远程浏览器（手机/公网弱网）下的轮询间隔，减少与终端/命令抢带宽。 */
export const REMOTE_POLL_MS = 8_000

/** 故障/离线设备指数退避序列（毫秒），封顶 60s。 */
export const FAILURE_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000] as const

export function backoffDelayMs(
  failures: number,
  normalIntervalMs = NORMAL_POLL_MS
): number {
  if (failures <= 0) return normalIntervalMs
  const idx = Math.min(failures - 1, FAILURE_BACKOFF_MS.length - 1)
  return Math.max(normalIntervalMs, FAILURE_BACKOFF_MS[idx])
}

export interface DevicePollerOptions<T> {
  ids: readonly number[]
  fetchOne: (id: number) => Promise<T>
  onSuccess: (id: number, data: T) => void
  onError: (id: number, error: unknown) => void
  /** 正常在线时的轮询间隔（默认 `NORMAL_POLL_MS`）。 */
  normalIntervalMs?: number
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void
}

export interface DevicePollerController {
  /** 立即触发指定设备（或全部设备）拉取并重置退避。 */
  triggerNow: (id?: number) => void
  /** 暂停或恢复轮询（配合窗口/页面可见性切换）。 */
  setPaused: (paused: boolean) => void
  /** 停止所有定时器并丢弃后续在途回调。 */
  dispose: () => void
}

interface LaneState {
  failures: number
  inFlight: boolean
  timer: ReturnType<typeof setTimeout> | null
}

/**
 * 多机独立车道轮询调度器：
 * - 每台设备独立计时，同一时刻至多 1 个在途请求；
 * - 正常设备按 3s 刷新，连续失败的设备进入指数退避（5s→15s→30s→60s），互不阻塞；
 * - 支持页面隐藏时暂停、恢复前台或手动刷新时重置退避并立即拉取。
 */
export function createDevicePoller<T>(
  options: DevicePollerOptions<T>
): DevicePollerController {
  const {
    ids,
    fetchOne,
    onSuccess,
    onError,
    normalIntervalMs = NORMAL_POLL_MS,
    setTimer = (fn, ms) => globalThis.setTimeout(fn, ms),
    clearTimer = (timer) => globalThis.clearTimeout(timer),
  } = options

  let disposed = false
  let paused = false
  const lanes = new Map<number, LaneState>()

  const clearLaneTimer = (lane: LaneState) => {
    if (lane.timer !== null) {
      clearTimer(lane.timer)
      lane.timer = null
    }
  }

  const scheduleNext = (id: number, lane: LaneState) => {
    if (disposed || paused) return
    clearLaneTimer(lane)
    const delay = backoffDelayMs(lane.failures, normalIntervalMs)
    lane.timer = setTimer(() => {
      lane.timer = null
      void runOne(id)
    }, delay)
  }

  const runOne = async (id: number) => {
    const lane = lanes.get(id)
    if (!lane || disposed || paused || lane.inFlight) return
    clearLaneTimer(lane)
    lane.inFlight = true
    try {
      const data = await fetchOne(id)
      if (disposed) return
      lane.failures = 0
      onSuccess(id, data)
    } catch (error) {
      if (disposed) return
      lane.failures += 1
      onError(id, error)
    } finally {
      lane.inFlight = false
      if (!disposed && !paused) {
        scheduleNext(id, lane)
      }
    }
  }

  for (const id of ids) {
    lanes.set(id, { failures: 0, inFlight: false, timer: null })
  }

  for (const id of ids) {
    void runOne(id)
  }

  return {
    triggerNow(targetId?: number) {
      if (disposed || paused) return
      const targets =
        targetId != null
          ? lanes.has(targetId)
            ? [targetId]
            : []
          : [...lanes.keys()]
      for (const id of targets) {
        const lane = lanes.get(id)
        if (!lane) continue
        lane.failures = 0
        clearLaneTimer(lane)
        void runOne(id)
      }
    },

    setPaused(nextPaused: boolean) {
      if (disposed || paused === nextPaused) return
      paused = nextPaused
      if (paused) {
        for (const lane of lanes.values()) {
          clearLaneTimer(lane)
        }
      } else {
        for (const [id, lane] of lanes) {
          if (!lane.inFlight) {
            void runOne(id)
          }
        }
      }
    },

    dispose() {
      disposed = true
      for (const lane of lanes.values()) {
        clearLaneTimer(lane)
      }
      lanes.clear()
    },
  }
}
