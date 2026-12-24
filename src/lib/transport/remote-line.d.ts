/** 外部权威给出的线路状态（如本机宿主的设备可达状态 `device://node-status` 的 `line`）。 */
export interface RemoteLineState {
  state: "online" | "connecting" | "offline" | "unavailable"
  /** `unavailable` 的原因码（如 `device.windowUnavailable`）；offline 缺省为 `device.notConnected`。 */
  reason?: string | null
}

/** 线路通断的外部权威：给了它，会话不自己 ping / 退避探测。 */
export interface RemoteLiveness {
  /** 订阅状态变化，返回退订函数。 */
  subscribe(cb: (line: RemoteLineState) => void): () => void
  /** 请对方复核（传输出错、调用因不通快速失败时；同一 tick 合并一次），结果经 `subscribe` 到达；限频归对方。 */
  recheck(): void
}

export interface RemoteSessionOptions {
  base(): string | Promise<string>
  /** 可选覆盖聚合事件 WS（`/__berth/events-ws`）的宿主 origin；未提供时保持默认 `location.origin`。 */
  eventsMuxOrigin?: string | (() => string | undefined)
  request?(path: string, init: RequestInit): Promise<Response>
  deliver(
    channel: number,
    packet: { index: number; message: ArrayBuffer }
  ): void
  alive(channel: number): boolean
  onEvent(name: string, payload: unknown): void
  onReset(): void
  onState?(open: boolean, error: unknown): void
  notice(text: string): void
  stall?(ms: number): void
  /** 是否直连本机回环宿主（如 Electron 桌面连接本机 `berth-desktop-host`）；为 true 时跳过每 2s 的 HTTP `/__berth/ping` 探测。 */
  isLoopback?: boolean
  /** 线路通断由外部给出（设备会话）；远程浏览器与本机宿主会话不传。 */
  liveness?: RemoteLiveness
}

export interface ChannelDiagnostics {
  gen: number
  activeConnections: number
  pendingReconnects: number
  attempts: number
  lastConnectMs: number
  lastOutageMs: number
}

export interface RemoteSessionDiagnostics {
  commands: ChannelDiagnostics
  events: ChannelDiagnostics
  terminal: ChannelDiagnostics
}

export interface RemoteSession {
  call<T>(
    cmd: string,
    payload: unknown,
    headers?: Record<string, string>,
    signal?: AbortSignal,
    /** 交回这次调用的编号（合并的请求是同一个）；终端专线上的命令没有。 */
    onCall?: (id: string) => void
  ): Promise<T>
  setEvents(names: string[]): void
  log(text: string): void
  wake(): void
  /** 宿主地址/端口切换后，主动断开旧连接并立刻以最新 base() 重连事件线、终端专线与命令线。 */
  reconnect(): void
  diagnostics(): RemoteSessionDiagnostics
  readonly open: boolean
  dispose(): void
}

export function createRemoteSession(
  options: RemoteSessionOptions
): RemoteSession
