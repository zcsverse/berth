export interface RemoteSessionOptions {
  base(): string | Promise<string>
  /** 可选覆盖聚合事件 WS（`/__berth/events-ws`）的宿主 origin；未提供时保持默认 `location.origin`。 */
  eventsMuxOrigin?: string | (() => string)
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
    signal?: AbortSignal
  ): Promise<T>
  setEvents(names: string[]): void
  log(text: string): void
  wake(): void
  diagnostics(): RemoteSessionDiagnostics
  readonly open: boolean
  dispose(): void
}

export function createRemoteSession(
  options: RemoteSessionOptions
): RemoteSession
