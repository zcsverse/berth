/**
 * 远程浏览器传输层：
 * 包装宿主 `remote/shim.js` 注入的 `window.__BERTH_REMOTE__` 桥接对象，
 * 复用 `remote-line.js` 维护的断线重连、补发与终端二进制专线。
 */

import { getRemoteBrowserBridge, type BerthRemoteBridge } from "./detect"
import type {
  TerminalChannelPacket,
  TerminalChannelRegistration,
} from "./electron-transport"
import type { CallOptions, Transport, UnsubscribeFn } from "./types"
import { subscribeLocalAppEvent } from "@/lib/desktop/platform"

export class RemoteTransport implements Transport {
  private readonly bridge: BerthRemoteBridge
  private readonly localListeners = new Map<
    string,
    Set<(payload: unknown) => void>
  >()
  private readonly cleanupFns: Array<() => void> = []

  constructor(bridge?: BerthRemoteBridge) {
    const resolved = bridge ?? getRemoteBrowserBridge()
    if (!resolved) {
      throw new Error(
        "Remote browser bridge (window.__BERTH_REMOTE__) is unavailable"
      )
    }
    this.bridge = resolved

    // 接收同窗口前端事件广播
    this.cleanupFns.push(
      subscribeLocalAppEvent(({ event, payload }) => {
        const set = this.localListeners.get(event)
        if (!set) return
        for (const handler of [...set]) {
          handler(payload)
        }
      })
    )
  }

  /** 注册一路终端输出回调，返回传给 `terminal_attach_channel` 的 `__CHANNEL__:<id>` 引用。 */
  registerTerminalChannel(
    handler: (packet: TerminalChannelPacket) => void
  ): TerminalChannelRegistration {
    return this.bridge.registerTerminalChannel(handler)
  }

  async call<T>(
    command: string,
    args?: Record<string, unknown>,
    options?: CallOptions
  ): Promise<T> {
    if (!options?.signal && !options?.onCall) {
      return this.bridge.invoke<T>(command, args)
    }
    return this.bridge.invoke<T>(command, args, {
      signal: options.signal,
      onCall: options.onCall,
    })
  }

  async callRaw<T>(
    command: string,
    body: Uint8Array,
    headers: Record<string, string>
  ): Promise<T> {
    return this.bridge.invoke<T>(command, body, { headers })
  }

  async subscribe<T>(
    event: string,
    handler: (payload: T) => void
  ): Promise<UnsubscribeFn> {
    const wrapped = handler as (payload: unknown) => void
    let set = this.localListeners.get(event)
    if (!set) {
      set = new Set()
      this.localListeners.set(event, set)
    }
    set.add(wrapped)

    const unsubRemote = this.bridge.subscribe<T>(event, handler)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      const current = this.localListeners.get(event)
      if (current) {
        current.delete(wrapped)
        if (current.size === 0) {
          this.localListeners.delete(event)
        }
      }
      unsubRemote()
    }
  }

  isDesktop(): boolean {
    return true
  }

  destroy(): void {
    for (const cleanup of this.cleanupFns.splice(0)) {
      cleanup()
    }
    this.localListeners.clear()
  }
}
