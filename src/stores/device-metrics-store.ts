import { create } from "zustand"
import { CHART_WINDOW_MS } from "@/components/devices/chart-geometry"
import { percentOf } from "@/components/devices/device-health"
import type { DeviceStats } from "@/lib/transport/device"

/** 单台设备保留的最大采样点数（30 分钟 × 20 点/分 = 600，留余量 720）。 */
const MAX_SAMPLES = 720

export interface MetricSample {
  /** 本机记录时间戳（毫秒），保证与图表时间窗口时钟一致。 */
  at: number
  cpu: number
  mem: number
  rxBps: number
  txBps: number
}

export interface DeviceMetricEntry {
  stats: DeviceStats | null
  error: string | null
  /** 最近一次成功采样时的本机时间戳（毫秒）。 */
  lastOkAt: number | null
  rxBps: number
  txBps: number
  prevNet: { at: number; rx: number; tx: number } | null
  history: MetricSample[]
}

interface DeviceMetricsStoreState {
  byId: Record<number, DeviceMetricEntry>
  recordSuccess: (id: number, stats: DeviceStats, now?: number) => void
  recordError: (id: number, error: string) => void
  remove: (id: number) => void
  clear: () => void
}

/**
 * 多机监控快照与 30 分钟采样历史的唯一前端状态源。
 * 独立于设备管理页组件生命周期：切走 Tab 再切回时历史曲线不归零。
 */
export const useDeviceMetricsStore = create<DeviceMetricsStoreState>()(
  (set) => ({
    byId: {},

    recordSuccess(id, stats, now = Date.now()) {
      set((state) => {
        const existing = state.byId[id]
        const prevNet = existing?.prevNet
        let rxBps = 0
        let txBps = 0
        if (prevNet && stats.at > prevNet.at) {
          const dt = (stats.at - prevNet.at) / 1000
          if (dt > 0) {
            rxBps = Math.max(0, (stats.net.rx - prevNet.rx) / dt)
            txBps = Math.max(0, (stats.net.tx - prevNet.tx) / dt)
          }
        }
        const memPct = percentOf(stats.memory.used, stats.memory.total)
        const cutoff = now - CHART_WINDOW_MS - 60_000
        const prevHistory = existing?.history ?? []
        const trimmed = prevHistory.filter((p) => p.at >= cutoff)
        const nextHistory = [
          ...trimmed,
          { at: now, cpu: stats.cpu.percent, mem: memPct, rxBps, txBps },
        ].slice(-MAX_SAMPLES)

        return {
          byId: {
            ...state.byId,
            [id]: {
              stats,
              error: null,
              lastOkAt: now,
              rxBps,
              txBps,
              prevNet: { at: stats.at, rx: stats.net.rx, tx: stats.net.tx },
              history: nextHistory,
            },
          },
        }
      })
    },

    recordError(id, error) {
      set((state) => {
        const existing = state.byId[id]
        return {
          byId: {
            ...state.byId,
            [id]: {
              stats: existing?.stats ?? null,
              error,
              lastOkAt: existing?.lastOkAt ?? null,
              rxBps: 0,
              txBps: 0,
              prevNet: existing?.prevNet ?? null,
              history: existing?.history ?? [],
            },
          },
        }
      })
    },

    remove(id) {
      set((state) => {
        if (!(id in state.byId)) return state
        const next = { ...state.byId }
        delete next[id]
        return { byId: next }
      })
    },

    clear() {
      set({ byId: {} })
    },
  })
)
