export type UnsubscribeFn = () => void

/**
 * Optional request tuning for commands that have a longer native deadline.
 * The host transport itself does not impose a client-side timeout, but the option stays
 * at the domain boundary so long-running calls keep one typed call shape.
 */
export interface CallOptions {
  timeoutMs?: number
  /** 发给这台设备（不带项目参数的设备级调用，如对方的工具、服务商）；0 / 不填按参数里的设备地址路由。 */
  device?: number
  /** 中止后不再等结果；远程连接上宿主同时丢掉还没发出的响应。桌面 IPC 不能中途取消，忽略。 */
  signal?: AbortSignal
  /** 这个错误码是正常结果（如可有可无的文件不存在），照常抛出，但操作时间线不记成失败。 */
  expectedError?: string
  /** 交回这次调用的编号，宿主日志里同一次调用用的是同一个；走桌面壳的命令没有。 */
  onCall?: (id: string) => void
}

/**
 * The single renderer-to-desktop transport boundary.
 *
 * This is intentionally small: connection setup, reconnect and the terminal
 * line protocol live in the implementations (`remote-line.js`), not here.
 */
export interface Transport {
  /** Invoke a registered host command. */
  call<T>(
    command: string,
    args?: Record<string, unknown>,
    options?: CallOptions
  ): Promise<T>

  /** Invoke a command with an opaque byte body when the command supports it. */
  callRaw?<T>(
    command: string,
    body: Uint8Array,
    headers: Record<string, string>
  ): Promise<T>

  /** Subscribe to a host event and return a synchronous cleanup function. */
  subscribe<T>(
    event: string,
    handler: (payload: T) => void
  ): Promise<UnsubscribeFn>

  /** Whether the current renderer is running inside the desktop shell. */
  isDesktop(): boolean

  /** Test-only cache cleanup hook for transports that own resources. */
  destroy?(): void
}
