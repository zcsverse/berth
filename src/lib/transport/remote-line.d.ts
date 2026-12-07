export interface RemoteSessionOptions {
  base(): string | Promise<string>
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
  readonly open: boolean
  dispose(): void
}

export function createRemoteSession(
  options: RemoteSessionOptions
): RemoteSession
