import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createRemoteSession } from "./remote-line"

/** 假的终端专线 WebSocket：记下发出的帧，测试里手动开、收、断。 */
class FakeSocket {
  static all: FakeSocket[] = []
  readonly sent: (string | Uint8Array)[] = []
  binaryType = "blob"
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onclose: ((event: { code: number }) => void) | null = null
  constructor(readonly url: string) {
    FakeSocket.all.push(this)
  }
  send(data: string | Uint8Array) {
    this.sent.push(data)
  }
  close() {}
  open(resumed = false, from?: number) {
    this.onopen?.()
    this.onmessage?.({ data: JSON.stringify({ resumed, from }) })
  }
  receive(data: ArrayBuffer | string) {
    this.onmessage?.({ data })
  }
  drop() {
    this.onclose?.({ code: 1006 })
  }
  inputs() {
    return this.sent.filter((d) => d instanceof Uint8Array && d[0] === 4)
  }
}

/** 假的事件流。 */
class FakeEventSource {
  static CLOSED = 2
  static all: FakeEventSource[] = []
  readyState = 1
  onmessage: ((event: { data: string; lastEventId: string }) => void) | null =
    null
  onerror: (() => void) | null = null
  private listeners = new Map<string, ((event: { data: string }) => void)[]>()
  constructor(readonly url: string) {
    FakeEventSource.all.push(this)
  }
  addEventListener(name: string, listener: (event: { data: string }) => void) {
    this.listeners.set(name, [...(this.listeners.get(name) ?? []), listener])
  }
  close() {
    this.readyState = FakeEventSource.CLOSED
  }
  hello(resumed: boolean, from?: number) {
    for (const listener of this.listeners.get("hello") ?? [])
      listener({ data: JSON.stringify({ resumed, from }) })
  }
  event(id: number, e: string, p: unknown) {
    this.onmessage?.({
      data: JSON.stringify({ e, p }),
      lastEventId: String(id),
    })
  }
}

interface Sent {
  path: string
  init: RequestInit
  resolve(response: Response): void
  reject(error: unknown): void
}

/** 假的 HTTP：记下请求，测试里逐个回。中止即以 AbortError 拒绝。`pong`：探测立即有回音。 */
function fakeRequest({ pong = false } = {}) {
  const sent: Sent[] = []
  const request = (path: string, init: RequestInit = {}) =>
    new Promise<Response>((resolve, reject) => {
      if (pong && path === "/__berth/ping")
        return resolve(new Response(null, { status: 204 }))
      sent.push({ path, init, resolve, reject })
      init.signal?.addEventListener("abort", () =>
        reject(new DOMException("Aborted", "AbortError"))
      )
    })
  const calls = () => sent.filter((s) => s.path.startsWith("/__berth/invoke/"))
  const pings = () => sent.filter((s) => s.path === "/__berth/ping")
  return { sent, request, calls, pings }
}

const header = (sent: Sent, name: string) =>
  (sent.init.headers as Record<string, string>)[name]

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    ...init,
    headers: { "content-type": "application/json", ...init.headers },
  })

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

function session(
  http: ReturnType<typeof fakeRequest>,
  overrides: Partial<Parameters<typeof createRemoteSession>[0]> = {}
) {
  const remote = createRemoteSession({
    base: () => "https://host",
    request: http.request,
    deliver: () => {},
    alive: () => true,
    onEvent: () => {},
    onReset: () => {},
    notice: () => {},
    ...overrides,
  })
  return remote
}

describe("remote line", () => {
  beforeEach(() => {
    FakeSocket.all = []
    FakeEventSource.all = []
    vi.stubGlobal("WebSocket", FakeSocket)
    vi.stubGlobal("EventSource", FakeEventSource)
  })
  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it("calls round-trip; an unchanged result comes back as a cached value", async () => {
    const http = fakeRequest()
    const remote = session(http)
    const first = remote.call("terminal_list_sessions", {}, { "x-a": "1" })
    await flush()
    const [call] = http.calls()
    expect(call.path).toBe("/__berth/invoke/terminal_list_sessions")
    expect(header(call, "berth-call")).toMatch(/^.+:1$/)
    expect(header(call, "berth-h-x-a")).toBe("1")
    expect(header(call, "berth-term")).toBeUndefined()
    call.resolve(json([{ terminalId: "t" }], { headers: { etag: '"ab"' } }))
    await expect(first).resolves.toEqual([{ terminalId: "t" }])

    const second = remote.call("terminal_list_sessions", {})
    await flush()
    const again = http.calls()[1]
    expect(header(again, "berth-if-none-match")).toBe('"ab"')
    again.resolve(new Response(null, { status: 304 }))
    await expect(second).resolves.toEqual([{ terminalId: "t" }])
  })

  it("the caller learns the call id; merged reads share one", async () => {
    const http = fakeRequest()
    const remote = session(http)
    const ids: string[] = []
    const onCall = (id: string) => ids.push(id)
    for (let n = 0; n < 2; n++)
      void remote.call("terminal_list_sessions", {}, {}, undefined, onCall)
    void remote.call("save_file", {}, {}, undefined, onCall)
    await flush()
    const short = http
      .calls()
      .map((call) => header(call, "berth-call"))
      .map((id) => id.replace(/^(.{8})[^:]*/, "$1"))
    expect(short).toHaveLength(2)
    expect(ids).toEqual([short[0], short[0], short[1]])
  })

  it("a slow device_fetch is logged with the path it forwards, not just the command name", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "performance",
      ],
    })
    // 假时钟从 0 起：页面「最近一次隐藏」也是 0，先走一段，免得这次调用被当成隐藏期间发出
    await vi.advanceTimersByTimeAsync(1000)
    const http = fakeRequest({ pong: true })
    // 新的模块实例：卡顿采样器是模块级的，前面的会话会留下已失效假时钟里的计时器。
    vi.resetModules()
    const fresh = await import("./remote-line")
    const remote = fresh.createRemoteSession({
      base: () => "https://host",
      request: http.request,
      deliver: () => {},
      alive: () => true,
      onEvent: () => {},
      onReset: () => {},
      notice: () => {},
    })
    const pending = remote.call("device_fetch", new Uint8Array(), {
      "berth-path": "/__berth/invoke/terminal_list_sessions?x=1",
    })
    await vi.advanceTimersByTimeAsync(0)
    await vi.advanceTimersByTimeAsync(3500)
    http.calls()[0].resolve(new Response(new Uint8Array(4)))
    await pending
    await vi.advanceTimersByTimeAsync(0)
    const logs = http.sent.filter((s) => s.path === "/__berth/log")
    const text = await Promise.all(
      logs.map((s) => new Response(s.init.body).text())
    )
    expect(text.join("\n")).toContain(
      "slow device_fetch:/__berth/invoke/terminal_list_sessions total="
    )
    remote.dispose()
  })

  it("a failed log upload marks the line down and waits instead of retrying in a tight loop", async () => {
    const http = fakeRequest()
    const remote = session(http)
    // 先通一次（真实页面里线路是通的，失败才会进死循环）
    const first = remote.call("terminal_list_sessions", {})
    await flush()
    http.calls()[0].resolve(json([]))
    await first
    expect(remote.open).toBe(true)
    remote.log("hello")
    await flush()
    const logs = () => http.sent.filter((s) => s.path === "/__berth/log")
    expect(logs()).toHaveLength(1)
    logs()[0].reject(new TypeError("Failed to fetch"))
    for (let i = 0; i < 20; i++) await flush()
    // 实测宿主停机 0.4 秒内重发 415 次；现在判断线路断开、等它恢复
    expect(logs()).toHaveLength(1)
    expect(remote.open).toBe(false)
    remote.dispose()
  })

  it("dispose ends pending calls and stops reconnecting", async () => {
    vi.useFakeTimers()
    const http = fakeRequest()
    const remote = session(http)
    const pending = remote.call("terminal_list_sessions", {})
    await vi.advanceTimersByTimeAsync(0)
    // 线路断了：调用改为等恢复，后台开始退避探测
    http.calls()[0].reject(new TypeError("network"))
    await vi.advanceTimersByTimeAsync(0)

    remote.dispose()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    const sent = http.sent.length
    const sockets = FakeSocket.all.length
    await vi.advanceTimersByTimeAsync(120_000)
    expect(http.sent.length).toBe(sent)
    expect(FakeSocket.all.length).toBe(sockets)
    await expect(remote.call("x", {})).rejects.toMatchObject({
      name: "AbortError",
    })
  })

  it("a result over the size cap is not kept for 304", async () => {
    const http = fakeRequest()
    const remote = session(http)
    const big = "x".repeat(4 * 1024 * 1024 + 1)
    const first = remote.call("read_file_base64", { path: "/a.png" })
    await flush()
    http.calls()[0].resolve(json(big, { headers: { etag: '"big"' } }))
    await expect(first).resolves.toBe(big)

    void remote.call("read_file_base64", { path: "/a.png" })
    await flush()
    expect(header(http.calls()[1], "berth-if-none-match")).toBeUndefined()
  })

  it("AC-013: 2 MB JSON 响应命中内存 ETag 缓存并在二次请求携带 if-none-match 命中 304", async () => {
    const http = fakeRequest()
    const remote = session(http)
    const twoMb = "a".repeat(2 * 1024 * 1024)
    const first = remote.call("get_workspace_snapshot", { path: "/repo" })
    await flush()
    http.calls()[0].resolve(json(twoMb, { headers: { etag: '"2mb"' } }))
    await expect(first).resolves.toBe(twoMb)

    const second = remote.call("get_workspace_snapshot", { path: "/repo" })
    await flush()
    const again = http.calls()[1]
    expect(header(again, "berth-if-none-match")).toBe('"2mb"')
    again.resolve(new Response(null, { status: 304 }))
    await expect(second).resolves.toBe(twoMb)
  })

  /** 按名字分开的 Cache Storage 替身。 */
  function fakeCaches() {
    const named = new Map<string, Map<string, Response>>()
    vi.stubGlobal("caches", {
      open: async (name: string) => {
        const entries = named.get(name) ?? new Map<string, Response>()
        named.set(name, entries)
        return {
          match: async (url: string) => entries.get(url)?.clone(),
          put: async (url: string, response: Response) => {
            entries.delete(url)
            entries.set(url, response)
          },
          keys: async () => [...entries.keys()].map((url) => ({ url })),
          delete: async (request: string | { url: string }) =>
            entries.delete(typeof request === "string" ? request : request.url),
        }
      },
    })
    return (name: string) => named.get(name)?.size ?? 0
  }

  /** 一个会话里调一次 `plugin_views`，宿主回 `body`（带 ETag）。 */
  async function fetchOnce(request: string, body: string, etag: string) {
    const http = fakeRequest()
    const result = session(http).call("plugin_views", { request })
    await flush()
    http.calls()[0].resolve(json(body, { headers: { etag } }))
    await expect(result).resolves.toBe(body)
    await flush()
  }

  /** 刷新页面后再调：应带上存下的 ETag，304 时拿回存下的内容。 */
  async function reloadTakes304(request: string, body: string, etag: string) {
    const reloaded = fakeRequest()
    const result = session(reloaded).call("plugin_views", { request })
    await flush()
    const again = reloaded.calls()[0]
    expect(header(again, "berth-if-none-match")).toBe(etag)
    again.resolve(new Response(null, { status: 304 }))
    await expect(result).resolves.toBe(body)
  }

  it("a large result is stored and outlives a reload: the next page takes a 304", async () => {
    const size = fakeCaches()
    const big = "x".repeat(1024 * 1024 + 1)
    await fetchOnce("audio", big, '"big"')
    expect(size("berth-results")).toBe(1)
    await reloadTakes304("audio", big, '"big"')
  })

  it("medium results go to their own tier and cannot push a large one out", async () => {
    const size = fakeCaches()
    const big = "x".repeat(1024 * 1024 + 1)
    await fetchOnce("audio", big, '"big"')
    const image = "y".repeat(100 * 1024)
    for (let i = 0; i < 70; i++) await fetchOnce(`img${i}`, image, `"i${i}"`)
    expect(size("berth-results-small")).toBe(64)
    expect(size("berth-results")).toBe(1)
    await reloadTakes304("img69", image, '"i69"')
    await reloadTakes304("audio", big, '"big"')
  })

  it("a command error rejects with the host's error value", async () => {
    const http = fakeRequest()
    const remote = session(http)
    const pending = remote.call("write_file", { path: "/x" })
    await flush()
    http.calls()[0].resolve(json({ code: "io" }, { status: 422 }))
    await expect(pending).rejects.toEqual({ code: "io" })
  })

  it("a call that fails on the network is resent with the same id once the host answers", async () => {
    vi.useFakeTimers()
    const http = fakeRequest()
    const remote = session(http)
    const pending = remote.call("create_file", { path: "/x" })
    await vi.advanceTimersByTimeAsync(0)
    http.calls()[0].reject(new TypeError("network"))
    await vi.advanceTimersByTimeAsync(0)
    expect(http.calls()).toHaveLength(1)
    // 线路恢复：探测有回音后同一 id 重发（宿主按 id 去重，不会执行两次）
    http
      .pings()
      .at(-1)!
      .resolve(new Response(null, { status: 204 }))
    await vi.advanceTimersByTimeAsync(0)
    const [first, resent] = http.calls()
    expect(header(resent, "berth-call")).toBe(header(first, "berth-call"))
    resent.resolve(json(true))
    await expect(pending).resolves.toBe(true)
  })

  it("identical calls queued while offline go out once", async () => {
    const http = fakeRequest()
    const remote = session(http)
    const polls = [1, 2, 3].map(() => remote.call("get_git_head", { p: 1 }))
    void remote.call("get_git_head", { p: 2 })
    await flush()
    const bodies = http
      .calls()
      .map((c) => new TextDecoder().decode(c.init.body as Uint8Array))
    expect(bodies).toEqual(['{"p":1}', '{"p":2}'])
    http.calls()[0].resolve(json("main"))
    await expect(Promise.all(polls)).resolves.toEqual(["main", "main", "main"])
  })

  it("an aborted call rejects, resets its request, and is not resent", async () => {
    const http = fakeRequest()
    const remote = session(http)
    const abort = new AbortController()
    const pending = remote.call("read_local_pdf_range", {}, {}, abort.signal)
    await flush()
    abort.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
    expect(http.calls()[0].init.signal?.aborted).toBe(true)
    await flush()
    expect(http.calls()).toHaveLength(1)
  })

  it("a host that stops answering pings has its calls aborted and resent", async () => {
    vi.useFakeTimers()
    const http = fakeRequest()
    const remote = session(http)
    await vi.advanceTimersByTimeAsync(0)
    FakeEventSource.all[0].hello(false)
    const pending = remote.call("get_git_head", {})
    await vi.advanceTimersByTimeAsync(0)
    const stuck = http.calls()[0]
    // 前台每 2 秒探测一次；15 秒没回音判死：在途调用中止，等线路恢复后重发
    await vi.advanceTimersByTimeAsync(2000 + 15000)
    expect(stuck.init.signal?.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(10)
    http
      .pings()
      .at(-1)!
      .resolve(new Response(null, { status: 204 }))
    await vi.advanceTimersByTimeAsync(0)
    const resent = http.calls().at(-1)!
    expect(resent).not.toBe(stuck)
    resent.resolve(json("main"))
    await expect(pending).resolves.toBe("main")
  })

  it("attach rides the page's terminal line; keys go out as input frames and survive a reconnect until acked", async () => {
    vi.useFakeTimers()
    const http = fakeRequest()
    const remote = session(http)
    await vi.advanceTimersByTimeAsync(0)
    const terminal = FakeSocket.all[0]
    expect(terminal.url).toMatch(
      /^wss:\/\/host\/__berth\/term\?client=.+&received=0/
    )
    terminal.open()

    const attached = remote.call("terminal_attach_channel", {
      terminalId: "t",
      clientId: "c",
      onOutput: "__CHANNEL__:7",
    })
    await vi.advanceTimersByTimeAsync(0)
    const [attach] = http.calls()
    expect(header(attach, "berth-term")).toBe(
      header(attach, "berth-call").split(":")[0]
    )
    const meta = new TextEncoder().encode('{"rows":1}')
    const snapshot = new Uint8Array(4 + meta.length + 2)
    new DataView(snapshot.buffer).setUint32(0, meta.length)
    snapshot.set(meta, 4)
    snapshot.set([104, 105], 4 + meta.length)
    attach.resolve(
      new Response(snapshot, {
        headers: { "content-type": "application/x-berth-snapshot" },
      })
    )
    vi.useRealTimers()
    await expect(attached).resolves.toEqual({ rows: 1, ansiBase64: "aGk=" })
    vi.useFakeTimers()

    const write = () =>
      remote.call("terminal_write_attached_raw", new Uint8Array([104, 105]), {
        "x-berth-terminal-id": "t",
        "x-berth-client-id": "c",
      })
    await expect(write()).resolves.toBeNull()
    expect(terminal.inputs()).toHaveLength(1)

    // 断线重连：没确认的按键从原偏移补发。
    terminal.drop()
    await vi.advanceTimersByTimeAsync(600)
    const again = FakeSocket.all[1]
    again.open(true)
    expect(again.inputs()).toHaveLength(1)
  })

  it("keys and resizes issued before the host finishes attaching wait for it instead of being dropped", async () => {
    vi.useFakeTimers()
    const http = fakeRequest()
    const remote = session(http)
    await vi.advanceTimersByTimeAsync(0)
    const line = FakeSocket.all[0]
    line.open(true)
    const attached = remote.call("terminal_attach_channel", {
      terminalId: "t",
      clientId: "c",
      onOutput: "__CHANNEL__:7",
    })
    await vi.advanceTimersByTimeAsync(0)
    const [attach] = http.calls()

    // 宿主还在 attach（中继上实测 3 秒多）：按键与 resize 都不能先到。
    await remote.call("terminal_write_attached_raw", new Uint8Array([97]), {
      "x-berth-terminal-id": "t",
      "x-berth-client-id": "c",
    })
    const resized = remote.call("terminal_resize_attached", {
      terminalId: "t",
      clientId: "c",
      rows: 30,
      cols: 100,
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(line.inputs()).toHaveLength(0)
    const resizes = () =>
      http
        .calls()
        .filter((c) => c.path === "/__berth/invoke/terminal_resize_attached")
    expect(resizes()).toHaveLength(0)

    attach.resolve(json({}))
    await attached
    await vi.advanceTimersByTimeAsync(0)
    expect(line.inputs()).toHaveLength(1)
    expect(resizes()).toHaveLength(1)
    resizes()[0].resolve(json(null))
    await expect(resized).resolves.toBeNull()
  })

  describe("commands ride the page's own WebSocket when the page talks to its host directly", () => {
    const FAKE = {
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "performance",
      ] as const,
    }
    const decoder = new TextDecoder()
    type Sent = { id: number; m: string; p: string; h: Record<string, string> }
    function requests(socket: FakeSocket): Sent[] {
      return socket.sent
        .filter((d): d is Uint8Array => d instanceof Uint8Array)
        .map((frame) => {
          const view = new DataView(frame.buffer, frame.byteOffset)
          const len = view.getUint32(4)
          return {
            id: view.getUint32(0),
            ...JSON.parse(decoder.decode(frame.subarray(8, 8 + len))),
          }
        })
    }
    /** 宿主回应：按 `chunks` 块切开（首块带状态与头）。 */
    function reply(
      socket: FakeSocket,
      id: number,
      status: number,
      body: string,
      chunks = 1
    ) {
      const bytes = new TextEncoder().encode(body)
      const head = new TextEncoder().encode(
        JSON.stringify({ "content-type": "application/json" })
      )
      const size = Math.ceil(bytes.length / chunks)
      for (let i = 0; i < chunks; i++) {
        const first = i === 0
        const part = bytes.subarray(i * size, (i + 1) * size)
        const frame = new Uint8Array(
          5 + (first ? 6 + head.length : 0) + part.length
        )
        const view = new DataView(frame.buffer)
        view.setUint32(0, id)
        view.setUint8(4, (first ? 1 : 0) | (i === chunks - 1 ? 2 : 0))
        let at = 5
        if (first) {
          view.setUint16(5, status)
          view.setUint32(7, head.length)
          frame.set(head, 11)
          at = 11 + head.length
        }
        frame.set(part, at)
        socket.receive(frame.buffer)
      }
    }
    async function direct() {
      vi.resetModules()
      const fresh = await import("./remote-line")
      const fetched: string[] = []
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          fetched.push(url)
          return url.endsWith("/__berth/ping")
            ? new Response(null, { status: 204 })
            : new Response('"via http"', {
                headers: { "content-type": "application/json" },
              })
        })
      )
      const remote = fresh.createRemoteSession({
        base: () => "https://host",
        deliver: () => {},
        alive: () => true,
        onEvent: () => {},
        onReset: () => {},
        notice: () => {},
      })
      await vi.advanceTimersByTimeAsync(0)
      const rpcs = () =>
        FakeSocket.all.filter((s) => s.url.includes("/__berth/rpc"))
      return { remote, fetched, rpcs }
    }
    const invokes = (socket: FakeSocket, cmd: string) =>
      requests(socket).filter((r) => r.p === `/__berth/invoke/${cmd}`)

    it("goes over HTTP until the host's first frame, then over the WebSocket with responses reassembled from chunks", async () => {
      vi.useFakeTimers(FAKE)
      const { remote, fetched, rpcs } = await direct()
      expect(rpcs()).toHaveLength(1)
      expect(rpcs()[0].url).toMatch(/^wss:\/\/host\/__berth\/rpc\?client=/)

      await expect(remote.call("early", {})).resolves.toBe("via http")
      expect(fetched.some((u) => u.endsWith("/__berth/invoke/early"))).toBe(
        true
      )

      rpcs()[0].open(true)
      const value = remote.call("later", { a: 1 })
      await vi.advanceTimersByTimeAsync(0)
      const [sent] = invokes(rpcs()[0], "later")
      expect(sent.m).toBe("POST")
      expect(sent.h["berth-call"]).toMatch(/:\d+$/)
      reply(rpcs()[0], sent.id, 200, '{"rows":[1,2,3],"name":"x"}', 3)
      await expect(value).resolves.toEqual({ rows: [1, 2, 3], name: "x" })
      expect(fetched.some((u) => u.endsWith("/__berth/invoke/later"))).toBe(
        false
      )
      remote.dispose()
    })

    it("once the WebSocket carries commands it is their only liveness check: no HTTP ping rides on top, its pongs keep the line up", async () => {
      vi.useFakeTimers(FAKE)
      const { remote, fetched, rpcs } = await direct()
      const line = rpcs()[0]
      line.open(true)
      const pingsBefore = fetched.filter((u) =>
        u.endsWith("/__berth/ping")
      ).length
      const answer = setInterval(() => line.receive('{"pong":true}'), 300)
      await vi.advanceTimersByTimeAsync(20000)
      clearInterval(answer)
      expect(requests(line).filter((r) => r.p === "/__berth/ping")).toEqual([])
      expect(fetched.filter((u) => u.endsWith("/__berth/ping"))).toHaveLength(
        pingsBefore
      )
      expect(remote.open).toBe(true)
      remote.dispose()
    })

    it("a page log carries a call id, so the copy re-sent after a takeover is recorded once", async () => {
      vi.useFakeTimers(FAKE)
      const { remote, rpcs } = await direct()
      rpcs()[0].open(true)
      remote.log("hello")
      await vi.advanceTimersByTimeAsync(0)
      const [sent] = requests(rpcs()[0]).filter((r) => r.p === "/__berth/log")
      expect(sent.h["berth-call"]).toMatch(/:\d+$/)
      remote.dispose()
    })

    it("a stalled command line is raced by a standby; the call in flight is re-sent there under the same call id", async () => {
      vi.useFakeTimers(FAKE)
      const { remote, rpcs } = await direct()
      const old = rpcs()[0]
      old.open(true)
      const value = remote.call("slow_one", {})
      await vi.advanceTimersByTimeAsync(0)
      const [first] = invokes(old, "slow_one")

      // 线路 ping 4 秒多没回音：另开备用，旧的不拆。
      await vi.advanceTimersByTimeAsync(6100)
      expect(rpcs()).toHaveLength(2)
      const standby = rpcs()[1]
      standby.open(true)
      const [again] = invokes(standby, "slow_one")
      expect(again.h["berth-call"]).toBe(first.h["berth-call"])
      // 旧连接晚到的回应不再算数。
      reply(old, first.id, 200, '"stale"')
      reply(standby, again.id, 200, '"fresh"')
      await expect(value).resolves.toBe("fresh")
      remote.dispose()
    })

    it("when the command line is lost outright, the call in flight is retried over HTTP", async () => {
      vi.useFakeTimers(FAKE)
      const { remote, fetched, rpcs } = await direct()
      rpcs()[0].open(true)
      const value = remote.call("lost_one", {})
      await vi.advanceTimersByTimeAsync(0)
      expect(invokes(rpcs()[0], "lost_one")).toHaveLength(1)
      rpcs()[0].drop()
      await vi.advanceTimersByTimeAsync(3000)
      await expect(value).resolves.toBe("via http")
      expect(fetched.some((u) => u.endsWith("/__berth/invoke/lost_one"))).toBe(
        true
      )
      remote.dispose()
    })
  })

  describe("the events stream races a standby too, and stalled lines hedge together", () => {
    const FAKE = {
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "performance",
      ] as const,
    }
    const byUrl = (part: string) =>
      FakeSocket.all.filter((s) => s.url.includes(part))
    async function lines() {
      const closed: FakeSocket[] = []
      vi.spyOn(FakeSocket.prototype, "close").mockImplementation(function (
        this: FakeSocket
      ) {
        closed.push(this)
      })
      // 事件复用连接挂在 window 上跨会话共享：每个用例从干净的开始。
      const w = window as unknown as Record<string, unknown>
      delete w.__BERTH_EVENTS_MUX_BY_ORIGIN__
      delete w.__BERTH_EVENTS_MUX__
      vi.resetModules()
      const fresh = await import("./remote-line")
      const events: unknown[] = []
      fresh.createRemoteSession({
        base: () => "https://host",
        eventsMuxOrigin: "https://host",
        request: fakeRequest({ pong: true }).request,
        deliver: () => {},
        alive: () => true,
        onEvent: (_name, payload) => events.push(payload),
        onReset: () => {},
        notice: () => {},
      })
      await vi.advanceTimersByTimeAsync(0)
      const [term] = byUrl("/__berth/term")
      term.open(true)
      const [mux] = byUrl("/__berth/events-ws")
      mux.onopen?.()
      const stream = JSON.parse(mux.sent[0] as string).stream
      mux.receive(JSON.stringify({ stream, type: "hello", resumed: true }))
      mux.receive(
        JSON.stringify({ stream, type: "event", id: 1, data: { e: "x", p: 1 } })
      )
      return { term, mux, stream, closed, events }
    }

    it("a stalled events socket opens a standby, which takes over and reopens the streams from what was received", async () => {
      vi.useFakeTimers(FAKE)
      const { term, mux, stream, closed, events } = await lines()
      // 终端线一直有回音，只有事件线卡住。
      const answer = setInterval(() => term.receive('{"pong":true}'), 500)
      await vi.advanceTimersByTimeAsync(1900)
      expect(byUrl("/__berth/events-ws")).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1200)
      const [, standby] = byUrl("/__berth/events-ws")
      expect(standby).toBeDefined()
      expect(closed).not.toContain(mux)

      standby.onopen?.()
      expect(closed).toContain(mux)
      expect(JSON.parse(standby.sent[0] as string)).toMatchObject({
        op: "open",
        stream,
        received: 1,
      })
      // 接管后旧连接再来的不收；宿主在新连接上从 received 起续。
      mux.receive(
        JSON.stringify({ stream, type: "event", id: 2, data: { e: "x", p: 9 } })
      )
      standby.receive(JSON.stringify({ stream, type: "hello", resumed: true }))
      standby.receive(
        JSON.stringify({ stream, type: "event", id: 2, data: { e: "x", p: 2 } })
      )
      await vi.advanceTimersByTimeAsync(100)
      expect(events).toEqual([1, 2])
      // 旧连接的 close 不再触发重连。
      mux.drop()
      await vi.advanceTimersByTimeAsync(1000)
      expect(byUrl("/__berth/events-ws")).toHaveLength(2)
      clearInterval(answer)
    })

    it("when the terminal line hedges, the events socket that is also waiting on a pong hedges with it", async () => {
      vi.useFakeTimers(FAKE)
      const { mux } = await lines()
      // 第一次 ping（1s）事件线回了，第二次（2s）没回；终端线一直没回。
      await vi.advanceTimersByTimeAsync(1500)
      mux.receive('{"pong":true}')
      await vi.advanceTimersByTimeAsync(1600)
      // 3s：终端线已等 2 秒开了备用；事件线才等 1 秒，自己还要再等 1 秒——跟着一起开。
      expect(byUrl("/__berth/term")).toHaveLength(2)
      expect(byUrl("/__berth/events-ws")).toHaveLength(2)
    })
  })

  describe("a stalled terminal line races a standby connection", () => {
    const FAKE = {
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "performance",
      ] as const,
    }
    function frame(channel: number, index: number) {
      const buffer = new ArrayBuffer(10)
      const view = new DataView(buffer)
      view.setUint8(0, 1)
      view.setUint32(1, channel)
      view.setUint32(5, index)
      view.setUint8(9, 65 + index)
      return buffer
    }
    async function attachedLine() {
      const http = fakeRequest()
      const delivered: number[] = []
      const closed: FakeSocket[] = []
      const closeArgs = new Map<FakeSocket, unknown[]>()
      vi.spyOn(FakeSocket.prototype, "close").mockImplementation(function (
        this: FakeSocket,
        ...args: unknown[]
      ) {
        closed.push(this)
        closeArgs.set(this, args)
      })
      // 新的模块实例：卡顿采样器是模块级的，前面没销毁的会话会留下已失效假时钟里的计时器。
      vi.resetModules()
      const fresh = await import("./remote-line")
      const remote = fresh.createRemoteSession({
        base: () => "https://host",
        request: http.request,
        deliver: (_channel, packet) => delivered.push(packet.index),
        alive: () => true,
        onEvent: () => {},
        onReset: () => {},
        notice: () => {},
      })
      await vi.advanceTimersByTimeAsync(0)
      const old = FakeSocket.all[0]
      old.open(true)
      const attached = remote.call("terminal_attach_channel", {
        terminalId: "t",
        clientId: "c",
        onOutput: "__CHANNEL__:7",
      })
      await vi.advanceTimersByTimeAsync(0)
      http.calls()[0].resolve(json({}))
      await attached
      old.receive(frame(7, 0))
      return { remote, old, delivered, closed, closeArgs }
    }
    const type = (remote: ReturnType<typeof session>) =>
      remote.call("terminal_write_attached_raw", new Uint8Array([97]), {
        "x-berth-terminal-id": "t",
        "x-berth-client-id": "c",
      })

    it("the standby takes over without tearing the old line first; frames the old line delivered meanwhile are not repeated", async () => {
      vi.useFakeTimers(FAKE)
      const { remote, old, delivered, closed, closeArgs } = await attachedLine()
      await type(remote)

      // ping 2 秒没回音：另开备用，旧的不拆。
      await vi.advanceTimersByTimeAsync(1900)
      expect(FakeSocket.all).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(1200)
      expect(FakeSocket.all).toHaveLength(2)
      const standby = FakeSocket.all[1]
      expect(standby.url).toContain("received=1")
      expect(closed).not.toContain(old)

      // 备用握手期间旧连接又送到一帧；宿主接管后从 received=1 起补发，那一帧会再来一次。
      old.receive(frame(7, 1))
      standby.open(true)
      expect(closed).toContain(old)
      // 页面主动关的带上原因：宿主据此把它当正常断开，不再记成异常
      expect(closeArgs.get(old)).toEqual([1000, "replaced"])
      standby.receive(frame(7, 1))
      standby.receive(frame(7, 2))
      old.receive(frame(7, 9))
      expect(delivered).toEqual([0, 1, 2])
      // 没确认的按键在接管的连接上补发。
      expect(standby.inputs()).toHaveLength(1)
      // 接管后旧连接的 close 不触发重连。
      old.drop()
      await vi.advanceTimersByTimeAsync(1000)
      expect(FakeSocket.all).toHaveLength(2)
    })

    it("a pong on the old line after the standby went out does not close the standby: the host has already handed the page to it", async () => {
      vi.useFakeTimers(FAKE)
      const { old, delivered, closed } = await attachedLine()
      await vi.advanceTimersByTimeAsync(6100)
      expect(FakeSocket.all).toHaveLength(2)
      const standby = FakeSocket.all[1]
      // 旧连接上在途的 pong 晚到；宿主收到备用时已接管，随即以 1006 断掉旧连接。
      old.receive('{"pong":true}')
      expect(closed).not.toContain(standby)
      old.receive(frame(7, 1))
      old.drop()
      await vi.advanceTimersByTimeAsync(1000)
      // 不另开第三条，等备用接管
      expect(FakeSocket.all).toHaveLength(2)
      standby.open(true)
      standby.receive(frame(7, 1))
      standby.receive(frame(7, 2))
      expect(delivered).toEqual([0, 1, 2])
      // 接管后线路照常，不触发重连。
      await vi.advanceTimersByTimeAsync(1000)
      expect(FakeSocket.all).toHaveLength(2)
    })

    it("the old line dying while the standby is in flight waits for the standby instead of opening a third", async () => {
      vi.useFakeTimers(FAKE)
      await attachedLine()
      await vi.advanceTimersByTimeAsync(6100)
      expect(FakeSocket.all).toHaveLength(2)
      FakeSocket.all[0].drop()
      await vi.advanceTimersByTimeAsync(1000)
      expect(FakeSocket.all).toHaveLength(2)
      // 备用也不成：超时后按常规重连。
      await vi.advanceTimersByTimeAsync(10000)
      expect(FakeSocket.all).toHaveLength(3)
    })
  })

  it("a stalled terminal line rides out a relay hiccup; keys typed in it are not dropped as stale", async () => {
    vi.useFakeTimers()
    const http = fakeRequest()
    const remote = session(http)
    await vi.advanceTimersByTimeAsync(0)
    FakeSocket.all[0].open()
    const attached = remote.call("terminal_attach_channel", {
      terminalId: "t",
      clientId: "c",
      onOutput: "__CHANNEL__:7",
    })
    await vi.advanceTimersByTimeAsync(0)
    http.calls()[0].resolve(json({}))
    await attached
    await remote.call("terminal_write_attached_raw", new Uint8Array([97]), {
      "x-berth-terminal-id": "t",
      "x-berth-client-id": "c",
    })

    // 中继上常见的数秒卡顿：不拆连接（以前 5 秒就判死重建）。
    await vi.advanceTimersByTimeAsync(8000)
    expect(FakeSocket.all).toHaveLength(1)

    // 真断了：判死后立即重连，卡顿开始时敲的键照样补发。
    await vi.advanceTimersByTimeAsync(8000)
    expect(FakeSocket.all).toHaveLength(2)
    FakeSocket.all[1].open(true)
    expect(FakeSocket.all[1].inputs()).toHaveLength(1)
  })

  it("a host that completes the handshake but never sends its first frame is a failed connect: backoff grows until it does", async () => {
    vi.useFakeTimers()
    const http = fakeRequest()
    session(http)
    await vi.advanceTimersByTimeAsync(0)

    // 握手成功、没有首帧：CONNECT_MS 内判建连失败（以前要等 15 秒判死，且握手一成功退避就归零）
    FakeSocket.all[0].onopen?.()
    await vi.advanceTimersByTimeAsync(9999)
    expect(FakeSocket.all).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(2)
    expect(FakeSocket.all).toHaveLength(2)

    FakeSocket.all[1].onopen?.()
    await vi.advanceTimersByTimeAsync(10000)
    // 第二次失败后退避：不立即再连
    await vi.advanceTimersByTimeAsync(100)
    expect(FakeSocket.all).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(FakeSocket.all).toHaveLength(3)

    // 首帧到了才算连上：之后再断，第一次重连立即发起
    FakeSocket.all[2].open(true)
    FakeSocket.all[2].drop()
    await vi.advanceTimersByTimeAsync(1)
    expect(FakeSocket.all).toHaveLength(4)
  })

  it("a long outage stretches the retry interval past the short-blip cap", async () => {
    // 断线时长按 performance.now() 算：假时钟也要接管它
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "performance",
      ],
    })
    const http = fakeRequest()
    session(http)
    // 宿主不在：每条专线一建就断；记下每次建连的时刻
    const startedAt: number[] = []
    for (let t = 0; t < 180000; t += 50) {
      await vi.advanceTimersByTimeAsync(50)
      while (startedAt.length < FakeSocket.all.length) {
        startedAt.push(t)
        FakeSocket.all[startedAt.length - 1].drop()
      }
    }
    const gaps = startedAt.slice(1).map((at, i) => at - startedAt[i])
    const early = gaps.filter((_, i) => startedAt[i + 1] < 50000)
    // 前一分钟：短抖动的上限（3s ± 25%）内
    expect(Math.max(...early)).toBeLessThanOrEqual(3800)
    // 断了几分钟：间隔放宽，但不超过长上限（15s ± 25%）
    expect(gaps[gaps.length - 1]).toBeGreaterThan(5000)
    expect(Math.max(...gaps)).toBeLessThanOrEqual(18800)
  })

  it("reports how long the line has been silent once it stalls, and clears on data", async () => {
    // 卡了多久按 performance.now 算：默认的假时钟不含它。
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "performance",
      ],
    })
    const http = fakeRequest()
    const stall = vi.fn()
    session(http, { stall })
    await vi.advanceTimersByTimeAsync(0)
    FakeSocket.all[0].open()
    FakeEventSource.all[0].hello(false)

    await vi.advanceTimersByTimeAsync(3000)
    expect(stall).toHaveBeenLastCalledWith(0)
    await vi.advanceTimersByTimeAsync(2000)
    expect(stall.mock.lastCall?.[0]).toBeGreaterThanOrEqual(4000)

    for (const ping of http.pings())
      ping.resolve(new Response(null, { status: 204 }))
    FakeSocket.all[0].receive('{"pong":true}')
    await vi.advanceTimersByTimeAsync(1000)
    expect(stall).toHaveBeenLastCalledWith(0)
  })

  it("a silent terminal line only counts as a stall while a terminal is attached", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "performance",
      ],
    })
    const http = fakeRequest()
    const stall = vi.fn()
    const remote = session(http, { stall })
    await vi.advanceTimersByTimeAsync(0)
    FakeSocket.all[0].open()
    FakeEventSource.all[0].hello(false)

    // 命令线照常回 ping，终端专线一直不回：没挂终端时不算卡。
    const answerPings = () => {
      for (const ping of http.pings())
        ping.resolve(new Response(null, { status: 204 }))
    }
    for (let i = 0; i < 5; i += 1) {
      answerPings()
      await vi.advanceTimersByTimeAsync(1000)
    }
    expect(stall).toHaveBeenLastCalledWith(0)

    void remote.call("terminal_attach_channel", {
      terminalId: "t",
      clientId: "c",
      onOutput: "__CHANNEL__:7",
    })
    answerPings()
    await vi.advanceTimersByTimeAsync(1000)
    expect(stall.mock.lastCall?.[0]).toBeGreaterThanOrEqual(4000)
  })

  it("writing to a terminal that is not attached fails instead of going nowhere", async () => {
    const remote = session(fakeRequest())
    await expect(
      remote.call("terminal_write_attached_raw", new Uint8Array([1]), {
        "x-berth-terminal-id": "x",
        "x-berth-client-id": "c",
      })
    ).rejects.toMatch(/not attached/)
  })

  it("events arrive in order; subscriptions are posted for this page", async () => {
    vi.useFakeTimers()
    const http = fakeRequest()
    const seen: [string, unknown][] = []
    const remote = session(http, {
      onEvent: (name, payload) => seen.push([name, payload]),
    })
    await vi.advanceTimersByTimeAsync(0)
    const [events] = FakeEventSource.all
    expect(events.url).toMatch(
      /^https:\/\/host\/__berth\/events\?client=.+&received=0$/
    )
    remote.setEvents(["a", "b"])
    await vi.advanceTimersByTimeAsync(20)
    const subscribe = http.sent.find((s) =>
      s.path.startsWith("/__berth/subscribe")
    )!
    expect(subscribe.path).toBe(
      `/__berth/subscribe?client=${new URL(events.url).searchParams.get("client")}`
    )
    expect(new TextDecoder().decode(subscribe.init.body as Uint8Array)).toBe(
      '["a","b"]'
    )
    events.hello(false)
    events.event(1, "a", 1)
    events.event(2, "b", { x: 2 })
    expect(seen).toEqual([
      ["a", 1],
      ["b", { x: 2 }],
    ])
  })

  it("after a host restart both lines count from what the new host says, so the next drop resumes", async () => {
    vi.useFakeTimers()
    session(fakeRequest({ pong: true }))
    await vi.advanceTimersByTimeAsync(0)
    const [line] = FakeSocket.all
    const [events] = FakeEventSource.all
    line.open(false, 0)
    events.hello(false, 0)
    line.receive(new ArrayBuffer(20))
    line.receive(new ArrayBuffer(20))
    events.event(5, "a", 1)
    // 宿主重启：新宿主从 0 计数，之后只发了一条就又断线
    line.drop()
    events.close()
    events.onerror?.()
    await vi.advanceTimersByTimeAsync(1100)
    expect(FakeSocket.all[1].url).toContain("received=2")
    FakeSocket.all[1].open(false, 0)
    FakeSocket.all[1].receive(new ArrayBuffer(20))
    FakeEventSource.all[1].hello(false, 0)
    FakeSocket.all[1].drop()
    FakeEventSource.all[1].close()
    FakeEventSource.all[1].onerror?.()
    await vi.advanceTimersByTimeAsync(1100)
    expect(FakeSocket.all[2].url).toContain("received=1")
    expect(FakeEventSource.all[2].url).toContain("received=0")
  })

  it("a reconnect the host cannot resume (resumed=false) makes the page re-pull", async () => {
    vi.useFakeTimers()
    const onReset = vi.fn()
    session(fakeRequest({ pong: true }), { onReset })
    await vi.advanceTimersByTimeAsync(0)
    FakeEventSource.all[0].hello(false)
    FakeEventSource.all[0].event(3, "a", 1)
    expect(onReset).not.toHaveBeenCalled()
    // 宿主心跳停了：重建事件流，带上已收条数
    await vi.advanceTimersByTimeAsync(40000 + 600)
    const [, reopened] = FakeEventSource.all
    expect(reopened.url).toContain("received=3")
    reopened.hello(true)
    expect(onReset).not.toHaveBeenCalled()
    reopened.close()
    reopened.onerror?.()
    await vi.advanceTimersByTimeAsync(1100)
    FakeEventSource.all[2].hello(false)
    expect(onReset).toHaveBeenCalledTimes(1)
  })

  it("AC-014: 主线程发生明显卡顿时心跳超时给予一次宽限探测，不立即判死中止在途请求", async () => {
    vi.useFakeTimers({
      toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
    })
    let fakeNow = 1000
    const nowSpy = vi
      .spyOn(performance, "now")
      .mockImplementation(() => fakeNow)
    try {
      const http = fakeRequest()
      const onState = vi.fn()
      const remote = session(http, { onState })
      await vi.advanceTimersByTimeAsync(0)
      FakeEventSource.all[0].hello(false)
      expect(onState).toHaveBeenLastCalledWith(true, null)

      const pending = remote.call("get_git_head", {})
      await vi.advanceTimersByTimeAsync(0)
      const inflightCall = http.calls()[0]

      // 推进 2s 触发命令线 ping(15_000ms)
      fakeNow += 2000
      await vi.advanceTimersByTimeAsync(2000)
      expect(http.pings().length).toBeGreaterThanOrEqual(1)

      // 模拟主线程卡顿 10 秒（> DEAD_MS / 2 = 7500ms），触发一次 LAG_TICK_MS 采样记下 10s 卡顿
      fakeNow += 10_000
      await vi.advanceTimersByTimeAsync(250)

      // 补齐剩余时间让首轮 ping(15_000ms) 超时
      fakeNow += 5000
      await vi.advanceTimersByTimeAsync(15_000)

      // 因检测到主线程严重卡顿，应给予一次宽限探测而非立即判死中止在途请求
      expect(inflightCall.init.signal?.aborted).toBe(false)
      expect(onState).not.toHaveBeenCalledWith(false, "no pong")

      // 宽限探测发出新的 ping，回复 204 后连接保持畅通，原在途请求正常完成
      http
        .pings()
        .at(-1)!
        .resolve(new Response(null, { status: 204 }))
      await vi.advanceTimersByTimeAsync(0)
      expect(inflightCall.init.signal?.aborted).toBe(false)

      inflightCall.resolve(json("main"))
      await expect(pending).resolves.toBe("main")
      remote.dispose()
    } finally {
      nowSpy.mockRestore()
    }
  })

  it("AC-B01: terminal_attach_channel 与 terminal_resize_attached 携带高优交互道头，历史拉取携带低优道头", async () => {
    vi.useFakeTimers()
    const http = fakeRequest()
    const remote = session(http)
    await vi.advanceTimersByTimeAsync(0)
    FakeEventSource.all[0].hello(false)

    const attachPromise = remote.call("terminal_attach_channel", {
      terminalId: "t1",
      clientId: "c1",
      onOutput: "__CHANNEL__:9",
      viewportOnly: true,
    })
    await vi.advanceTimersByTimeAsync(0)
    const attachReq = http.calls()[0]
    expect(
      (attachReq.init.headers as Record<string, string>)["berth-lane"]
    ).toBe("interactive")
    attachReq.resolve(json({ terminalId: "t1", sequence: 1 }))
    await attachPromise

    const resizePromise = remote.call("terminal_resize_attached", {
      terminalId: "t1",
      clientId: "c1",
      rows: 24,
      cols: 80,
    })
    await vi.advanceTimersByTimeAsync(0)
    const resizeReq = http.calls()[1]
    expect(
      (resizeReq.init.headers as Record<string, string>)["berth-lane"]
    ).toBe("interactive")
    resizeReq.resolve(json({ terminalId: "t1", sequence: 2 }))
    await resizePromise

    const historyPromise = remote.call("terminal_capture_history", {
      terminalId: "t1",
      beforeOffset: 24,
      limit: 500,
    })
    await vi.advanceTimersByTimeAsync(0)
    const historyReq = http.calls()[2]
    expect(
      (historyReq.init.headers as Record<string, string>)["berth-lane"]
    ).toBe("bulk")
    historyReq.resolve(json({ ansiBase64: "", linesReturned: 0 }))
    await historyPromise

    const contextPromise = remote.call("content_query_complete", {
      requestId: 1,
      result: { content: "x" },
    })
    await vi.advanceTimersByTimeAsync(0)
    const contextReq = http.calls()[3]
    expect(
      (contextReq.init.headers as Record<string, string>)["berth-lane"]
    ).toBe("bulk")
    contextReq.resolve(json(null))
    await contextPromise

    const viewsPromise = remote.call("runtime_bridge_operation", {
      args: { method: "task.views", folderId: 1, params: {} },
    })
    await vi.advanceTimersByTimeAsync(0)
    const viewsReq = http.calls()[4]
    expect(
      (viewsReq.init.headers as Record<string, string>)["berth-lane"]
    ).toBe("bulk")
    viewsReq.resolve(json({ ok: true, result: { tasks: [] } }))
    await viewsPromise

    const normalPromise = remote.call("read_file", { path: "/tmp/a" })
    await vi.advanceTimersByTimeAsync(0)
    const normalReq = http.calls()[5]
    expect(
      (normalReq.init.headers as Record<string, string>)["berth-lane"]
    ).toBeUndefined()
    normalReq.resolve(json("ok"))
    await normalPromise

    remote.dispose()
  })

  it("FR-012: 连续并发 drop/wake 保持每逻辑通道单飞重连（有效连接 ≤ 1，在途重连 ≤ 1）并递增 gen", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "performance",
      ],
    })
    const randomSpy = vi.spyOn(Math, "random").mockReturnValue(0.8)
    try {
      const http = fakeRequest()
      const remote = session(http)
      await vi.advanceTimersByTimeAsync(0)

      const term0 = FakeSocket.all[0]
      const es0 = FakeEventSource.all[0]
      const clientId = new URL(es0.url).searchParams.get("client")!
      const ownSockets = () =>
        FakeSocket.all.filter((s) => s.url.includes(`client=${clientId}`))
      const ownEvents = () =>
        FakeEventSource.all.filter((s) => s.url.includes(`client=${clientId}`))
      term0.open()
      es0.hello(false)

      const initialDiag = remote.diagnostics()
      expect(initialDiag.terminal.gen).toBe(1)
      expect(initialDiag.terminal.activeConnections).toBe(1)
      expect(initialDiag.events.gen).toBe(1)
      expect(initialDiag.events.activeConnections).toBe(1)
      expect(initialDiag.commands.gen).toBe(1)
      expect(initialDiag.commands.activeConnections).toBe(1)

      // 模拟连续并发断线与多次 wake/online 冲击
      term0.drop()
      term0.drop()
      es0.close()
      es0.onerror?.()
      es0.onerror?.()

      // 第一次立即重连建立中，再连续调用多次 wake() 不应并发创建第二条连接
      await vi.advanceTimersByTimeAsync(0)
      expect(ownSockets()).toHaveLength(2)
      expect(ownEvents()).toHaveLength(2)

      remote.wake()
      remote.wake()
      window.dispatchEvent(new Event("online"))
      await vi.advanceTimersByTimeAsync(0)

      // 仍在建连中：每条通道最多只有 1 个在途重连，不会额外新建连接
      expect(ownSockets()).toHaveLength(2)
      expect(ownEvents()).toHaveLength(2)
      const connectingDiag = remote.diagnostics()
      expect(connectingDiag.terminal.activeConnections).toBe(0)
      expect(connectingDiag.terminal.pendingReconnects).toBe(1)
      expect(connectingDiag.events.activeConnections).toBe(0)
      expect(connectingDiag.events.pendingReconnects).toBe(1)
      // 命令线 wake 单飞：并发多次 wake 只发 1 条 ping
      expect(http.pings()).toHaveLength(1)

      // 若建连再次断开，触发带抖动的退避（500ms * (1 + (0.8*2-1)*0.25) = 575ms）
      ownSockets()[1].drop()
      await vi.advanceTimersByTimeAsync(500)
      expect(ownSockets()).toHaveLength(2)
      await vi.advanceTimersByTimeAsync(100)
      expect(ownSockets()).toHaveLength(3)

      // 恢复成功：gen 递增，有效连接恢复为 1，在途重连归 0
      ownSockets()[2].open(true)
      ownEvents()[1].hello(true)
      http
        .pings()
        .at(-1)!
        .resolve(new Response(null, { status: 204 }))
      await vi.advanceTimersByTimeAsync(0)

      const recoveredDiag = remote.diagnostics()
      expect(recoveredDiag.terminal.gen).toBe(3)
      expect(recoveredDiag.terminal.activeConnections).toBe(1)
      expect(recoveredDiag.terminal.pendingReconnects).toBe(0)
      expect(recoveredDiag.events.gen).toBe(2)
      expect(recoveredDiag.events.activeConnections).toBe(1)
      expect(recoveredDiag.events.pendingReconnects).toBe(0)

      remote.dispose()
    } finally {
      randomSpy.mockRestore()
    }
  })

  it("FR-012: 在线高频并发只读查询 terminal_list_sessions 合并为 1 次底层请求，写命令不合并", async () => {
    const http = fakeRequest()
    const remote = session(http)
    await flush()
    FakeEventSource.all[0].hello(false)
    expect(remote.open).toBe(true)

    // 并发 5 次相同参数的只读列表查询：底层只发 1 次请求
    const polls = Array.from({ length: 5 }, () =>
      remote.call("terminal_list_sessions", { folderId: 1 })
    )
    // 不同参数与写命令独立发送
    const otherPoll = remote.call("terminal_list_sessions", { folderId: 2 })
    const write1 = remote.call("create_file", { path: "/a" })
    const write2 = remote.call("create_file", { path: "/a" })

    await flush()
    expect(http.calls()).toHaveLength(4)
    expect(
      http
        .calls()
        .filter((c) => c.path === "/__berth/invoke/terminal_list_sessions")
    ).toHaveLength(2)

    http.calls()[0].resolve(json([{ terminalId: "t1" }]))
    http.calls()[1].resolve(json([{ terminalId: "t2" }]))
    http.calls()[2].resolve(json({ id: 1 }))
    http.calls()[3].resolve(json({ id: 2 }))

    await expect(Promise.all(polls)).resolves.toEqual([
      [{ terminalId: "t1" }],
      [{ terminalId: "t1" }],
      [{ terminalId: "t1" }],
      [{ terminalId: "t1" }],
      [{ terminalId: "t1" }],
    ])
    await expect(otherPoll).resolves.toEqual([{ terminalId: "t2" }])
    await expect(write1).resolves.toEqual({ id: 1 })
    await expect(write2).resolves.toEqual({ id: 2 })

    remote.dispose()
  })

  it("FR-012: 断网 30s 期间只读查询有界快速失败不堆积，恢复后 5s 内列表首包可用", async () => {
    vi.useFakeTimers({
      toFake: [
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "performance",
      ],
    })
    let networkDown = false
    const invokeCalls: string[] = []
    const request = (path: string, init: RequestInit = {}) =>
      new Promise<Response>((resolve, reject) => {
        if (path.startsWith("/__berth/invoke/")) invokeCalls.push(path)
        if (networkDown) {
          reject(new TypeError("Failed to fetch"))
          return
        }
        if (path === "/__berth/ping") {
          resolve(new Response(null, { status: 204 }))
          return
        }
        if (path === "/__berth/invoke/terminal_list_sessions") {
          resolve(json([{ terminalId: "t-recovered" }]))
          return
        }
        resolve(new Response(null, { status: 204 }))
        void init
      })

    const remote = createRemoteSession({
      base: () => "https://host",
      request,
      deliver: () => {},
      alive: () => true,
      onEvent: () => {},
      onReset: () => {},
      notice: () => {},
    })
    await vi.advanceTimersByTimeAsync(0)
    FakeEventSource.all[0].hello(false)
    expect(remote.open).toBe(true)

    // 断网开始：一次调用失败使命令线进入断线重连窗口
    networkDown = true
    const triggerErr = remote.call("terminal_list_sessions", {}).catch((e) => e)
    await vi.advanceTimersByTimeAsync(4100)
    const firstErr = await triggerErr
    expect(firstErr).toMatchObject({
      name: "TimeoutError",
      code: "OFFLINE_TIMEOUT",
    })
    expect(remote.open).toBe(false)

    // 模拟持续断网至 30s：每 5s 前端并发轮询 3 次，均应在 4s 内快速失败且不发死链 HTTP 请求
    const callsBeforeLoop = invokeCalls.length
    for (let elapsed = 5000; elapsed < 30_000; elapsed += 5000) {
      const batch = [1, 2, 3].map(() =>
        remote.call("terminal_list_sessions", {}).catch((e) => e)
      )
      await vi.advanceTimersByTimeAsync(4100)
      const errors = await Promise.all(batch)
      for (const err of errors) {
        expect(err).toMatchObject({
          name: "TimeoutError",
          code: "OFFLINE_TIMEOUT",
        })
      }
      await vi.advanceTimersByTimeAsync(900)
    }
    // 断线窗口内轮询全部在本地快速失败，未向死链路堆积任何 HTTP 请求
    expect(invokeCalls.length).toBe(callsBeforeLoop)

    // 第 30s 恢复网络：不超过 5s 自动探测恢复并拿到首包列表，且无旧请求堆积重放
    networkDown = false
    const recoverStart = performance.now()
    await vi.advanceTimersByTimeAsync(4500)
    expect(remote.open).toBe(true)
    const list = await remote.call("terminal_list_sessions", {})
    const recoverElapsed = performance.now() - recoverStart

    expect(list).toEqual([{ terminalId: "t-recovered" }])
    expect(recoverElapsed).toBeLessThanOrEqual(5000)
    // 恢复后仅发出本次 1 个列表请求，无断网期旧请求堆积
    expect(invokeCalls.length).toBe(callsBeforeLoop + 1)

    remote.dispose()
  })

  it("FR-012: 断线期连续 PTY resize 只缓存最新尺寸，重连恢复后合并发送 1 次最终尺寸", async () => {
    vi.useFakeTimers()
    const http = fakeRequest()
    const remote = session(http)
    await vi.advanceTimersByTimeAsync(0)
    FakeEventSource.all[0].hello(false)
    FakeSocket.all[0].open()

    // 先 attach 终端
    const attachPromise = remote.call("terminal_attach_channel", {
      terminalId: "t1",
      clientId: "c1",
      onOutput: "__CHANNEL__:11",
    })
    await vi.advanceTimersByTimeAsync(0)
    http.calls()[0].resolve(json({ terminalId: "t1", sequence: 1 }))
    await attachPromise

    // 模拟终端专线断线重连中
    FakeSocket.all[0].drop()
    await vi.advanceTimersByTimeAsync(0)

    // 断线期间连续触发 5 次不同尺寸 resize
    const sizes = [
      { rows: 24, cols: 80 },
      { rows: 26, cols: 90 },
      { rows: 28, cols: 100 },
      { rows: 30, cols: 110 },
      { rows: 36, cols: 120 },
    ]
    const resizePromises = sizes.map((size) =>
      remote.call("terminal_resize_attached", {
        terminalId: "t1",
        clientId: "c1",
        ...size,
      })
    )
    await vi.advanceTimersByTimeAsync(0)

    // 断线期间 0 次 resize 发往底层 HTTP
    const resizeCallsOffline = http
      .calls()
      .filter((c) => c.path === "/__berth/invoke/terminal_resize_attached")
    expect(resizeCallsOffline).toHaveLength(0)

    // 专线重连恢复（resumed=true）：仅合并发送 1 次最终尺寸 (36x120)
    FakeSocket.all[1].open(true)
    await vi.advanceTimersByTimeAsync(0)

    const resizeCallsAfter = http
      .calls()
      .filter((c) => c.path === "/__berth/invoke/terminal_resize_attached")
    expect(resizeCallsAfter).toHaveLength(1)
    const sentBody = JSON.parse(
      new TextDecoder().decode(resizeCallsAfter[0].init.body as Uint8Array)
    )
    expect(sentBody).toEqual({ ch: 11, rows: 36, cols: 120 })

    resizeCallsAfter[0].resolve(
      json({ terminalId: "t1", rows: 36, cols: 120, sequence: 2 })
    )
    const results = await Promise.all(resizePromises)
    for (const res of results) {
      expect(res).toEqual({
        terminalId: "t1",
        rows: 36,
        cols: 120,
        sequence: 2,
      })
    }

    remote.dispose()
  })

  it("多个 session 复用同一个 250ms 全局 lag 采样器，并在全部 dispose 后停止", async () => {
    vi.useFakeTimers()
    vi.resetModules()
    const { createRemoteSession: freshCreate } = await import("./remote-line")
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval")
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval")
    try {
      const make = () =>
        freshCreate({
          base: () => "https://host",
          request: fakeRequest().request,
          deliver: () => {},
          alive: () => true,
          onEvent: () => {},
          onReset: () => {},
          notice: () => {},
        })
      const s1 = make()
      const s2 = make()
      const lagCalls = setIntervalSpy.mock.calls.filter(
        ([, delay]) => delay === 250
      )
      expect(lagCalls).toHaveLength(1)
      const lagTimerId =
        setIntervalSpy.mock.results[
          setIntervalSpy.mock.calls.findIndex(([, delay]) => delay === 250)
        ]?.value

      s1.dispose()
      expect(clearIntervalSpy).not.toHaveBeenCalledWith(lagTimerId)

      s2.dispose()
      expect(clearIntervalSpy).toHaveBeenCalledWith(lagTimerId)
    } finally {
      setIntervalSpy.mockRestore()
      clearIntervalSpy.mockRestore()
    }
  })

  it("全局 lag 采样器在 document.hidden 时暂停，切回可见时恢复", async () => {
    vi.useFakeTimers()
    vi.resetModules()
    const { createRemoteSession: freshCreate } = await import("./remote-line")
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval")
    const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval")
    const originalHidden = Object.getOwnPropertyDescriptor(document, "hidden")
    const originalVisibility = Object.getOwnPropertyDescriptor(
      document,
      "visibilityState"
    )
    const setHidden = (hidden: boolean) => {
      Object.defineProperty(document, "hidden", {
        configurable: true,
        get: () => hidden,
      })
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => (hidden ? "hidden" : "visible"),
      })
      document.dispatchEvent(new Event("visibilitychange"))
    }
    try {
      const remote = freshCreate({
        base: () => "https://host",
        request: fakeRequest().request,
        deliver: () => {},
        alive: () => true,
        onEvent: () => {},
        onReset: () => {},
        notice: () => {},
      })
      const lagCalls = () =>
        setIntervalSpy.mock.calls.filter(([, delay]) => delay === 250)
      expect(lagCalls()).toHaveLength(1)
      const firstLagTimerId =
        setIntervalSpy.mock.results[
          setIntervalSpy.mock.calls.findIndex(([, delay]) => delay === 250)
        ]?.value

      setHidden(true)
      expect(clearIntervalSpy).toHaveBeenCalledWith(firstLagTimerId)

      const countBeforeShow = lagCalls().length
      setHidden(false)
      expect(lagCalls().length).toBeGreaterThan(countBeforeShow)

      const clearCountBeforeDispose = clearIntervalSpy.mock.calls.length
      remote.dispose()
      expect(clearIntervalSpy.mock.calls.length).toBeGreaterThan(
        clearCountBeforeDispose
      )
    } finally {
      if (originalHidden) {
        Object.defineProperty(document, "hidden", originalHidden)
      } else {
        delete (document as unknown as Record<string, unknown>).hidden
      }
      if (originalVisibility) {
        Object.defineProperty(document, "visibilityState", originalVisibility)
      } else {
        delete (document as unknown as Record<string, unknown>).visibilityState
      }
      setIntervalSpy.mockRestore()
      clearIntervalSpy.mockRestore()
    }
  })

  it("仅在传入 options.stall 回调时才创建 1000ms 定时器", () => {
    vi.useFakeTimers()
    const setIntervalSpy = vi.spyOn(globalThis, "setInterval")
    // 探测也是每秒一次：比较两个会话各自建的 1000ms 定时器数。
    const perSecond = () =>
      setIntervalSpy.mock.calls.filter(([, delay]) => delay === 1000).length
    try {
      const withoutStall = session(fakeRequest())
      const probeOnly = perSecond()

      const withStall = session(fakeRequest(), { stall: vi.fn() })
      expect(perSecond() - probeOnly).toBe(probeOnly + 1)

      withoutStall.dispose()
      withStall.dispose()
    } finally {
      setIntervalSpy.mockRestore()
    }
  })

  it("本机回环连接跳过定时 HTTP /__berth/ping，仍保留 WS 自身连接与重连", async () => {
    vi.useFakeTimers()
    const http = fakeRequest()
    const remote = session(http, {
      base: () => "http://127.0.0.1:43210",
      isLoopback: true,
    })
    await vi.advanceTimersByTimeAsync(0)
    FakeEventSource.all[0].hello(false)
    FakeSocket.all[0].open(false)
    expect(remote.open).toBe(true)

    await vi.advanceTimersByTimeAsync(10_000)
    expect(http.pings()).toHaveLength(0)
    expect(FakeSocket.all[0].sent).toContain("ping")

    // WS 断开后仍按原有重连逻辑新建连接
    FakeSocket.all[0].drop()
    await vi.advanceTimersByTimeAsync(100)
    expect(FakeSocket.all.length).toBeGreaterThanOrEqual(2)

    remote.dispose()
  })

  describe("liveness：通断由外部权威（宿主的设备可达状态）给出", () => {
    type LineState = "online" | "connecting" | "offline" | "unavailable"
    function fakeLiveness() {
      let cb: ((line: { state: LineState; reason?: string }) => void) | null =
        null
      const recheck = vi.fn()
      return {
        liveness: {
          subscribe(next: (line: { state: LineState }) => void) {
            cb = next
            return () => {
              cb = null
            }
          },
          recheck,
        },
        push: (state: LineState, reason?: string) => cb?.({ state, reason }),
        recheck,
      }
    }

    it("不发命令线 HTTP ping、不退避探测；online 前不建事件流与终端专线，调用排队", async () => {
      vi.useFakeTimers()
      const http = fakeRequest()
      const line = fakeLiveness()
      const remote = session(http, { liveness: line.liveness })
      const pending = remote.call("create_file", { path: "/x" })
      await vi.advanceTimersByTimeAsync(30_000)
      expect(http.sent).toHaveLength(0)
      expect(FakeSocket.all).toHaveLength(0)
      expect(FakeEventSource.all).toHaveLength(0)

      line.push("connecting")
      await vi.advanceTimersByTimeAsync(5_000)
      expect(http.sent).toHaveLength(0)

      line.push("online")
      await vi.advanceTimersByTimeAsync(0)
      expect(remote.open).toBe(true)
      expect(FakeSocket.all).toHaveLength(1)
      expect(FakeEventSource.all).toHaveLength(1)
      const [call] = http.calls()
      call.resolve(json(true))
      await expect(pending).resolves.toBe(true)

      await vi.advanceTimersByTimeAsync(20_000)
      expect(http.pings()).toHaveLength(0)
      expect(line.recheck).not.toHaveBeenCalled()
      remote.dispose()
    })

    it("经设备隧道的终端线卡住时不开备用（同一条设备连接，新开的一样慢），到 15 秒才判死重连", async () => {
      vi.useFakeTimers({
        toFake: [
          "setTimeout",
          "clearTimeout",
          "setInterval",
          "clearInterval",
          "performance",
        ],
      })
      // 新的模块实例：卡顿采样器是模块级的，别的用例留下的计时器会让页面看起来一直卡着。
      vi.resetModules()
      const fresh = await import("./remote-line")
      const line = fakeLiveness()
      const remote = fresh.createRemoteSession({
        base: () => "https://host",
        request: fakeRequest().request,
        deliver: () => {},
        alive: () => true,
        onEvent: () => {},
        onReset: () => {},
        notice: () => {},
        liveness: line.liveness,
      })
      line.push("online")
      await vi.advanceTimersByTimeAsync(0)
      const [term] = FakeSocket.all
      term.open(true)
      await vi.advanceTimersByTimeAsync(13_000)
      expect(FakeSocket.all).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(4_000)
      expect(FakeSocket.all).toHaveLength(2)
      remote.dispose()
    })

    it("offline / unavailable：新发与排队的调用立即失败并带错误码", async () => {
      const http = fakeRequest()
      const line = fakeLiveness()
      const remote = session(http, { liveness: line.liveness })
      line.push("connecting")
      const queued = remote.call("create_file", {})
      await flush()
      expect(http.calls()).toHaveLength(0)

      line.push("unavailable", "device.windowUnavailable")
      await expect(queued).rejects.toMatchObject({
        code: "device.windowUnavailable",
        message: "device.windowUnavailable",
      })
      await expect(remote.call("create_file", {})).rejects.toMatchObject({
        code: "device.windowUnavailable",
      })
      line.push("offline")
      await expect(remote.call("list_folders", {})).rejects.toMatchObject({
        code: "device.notConnected",
      })
      expect(http.sent).toHaveLength(0)
      remote.dispose()
    })

    it("unavailable 时连续调用快速失败，每个 tick 只请一次复核；权威报 online 后新调用放行", async () => {
      vi.useFakeTimers()
      const http = fakeRequest()
      const line = fakeLiveness()
      const remote = session(http, { liveness: line.liveness })
      line.push("connecting")
      // 排队中被拒的调用也请复核
      const queued = [1, 2].map(() => remote.call("create_file", {}))
      line.push("unavailable", "device.windowUnavailable")
      await Promise.allSettled(queued)
      await vi.advanceTimersByTimeAsync(0)
      expect(line.recheck).toHaveBeenCalledTimes(1)

      const burst = [1, 2, 3].map(() => remote.call("read_file", { p: 1 }))
      for (const call of burst)
        await expect(call).rejects.toMatchObject({
          code: "device.windowUnavailable",
        })
      await vi.advanceTimersByTimeAsync(0)
      expect(line.recheck).toHaveBeenCalledTimes(2)

      // 下一个 tick 再失败，再请一次（限频归宿主）
      await expect(remote.call("read_file", { p: 2 })).rejects.toBeDefined()
      await vi.advanceTimersByTimeAsync(0)
      expect(line.recheck).toHaveBeenCalledTimes(3)
      expect(http.sent).toHaveLength(0)

      line.push("online")
      const next = remote.call("create_file", { path: "/y" })
      await vi.advanceTimersByTimeAsync(0)
      http.calls()[0].resolve(json(true))
      await expect(next).resolves.toBe(true)
      expect(line.recheck).toHaveBeenCalledTimes(3)
      remote.dispose()
    })

    it("online 时传输出错只请权威复核，不 ping、不自己退避；它再报 online 后同 id 重发", async () => {
      vi.useFakeTimers()
      const http = fakeRequest()
      const line = fakeLiveness()
      const remote = session(http, { liveness: line.liveness })
      line.push("online")
      const pending = remote.call("create_file", { path: "/x" })
      await vi.advanceTimersByTimeAsync(0)
      http.calls()[0].reject(new TypeError("network"))
      await vi.advanceTimersByTimeAsync(30_000)
      expect(line.recheck).toHaveBeenCalledTimes(1)
      expect(http.pings()).toHaveLength(0)
      expect(http.calls()).toHaveLength(1)

      line.push("online")
      await vi.advanceTimersByTimeAsync(0)
      const [first, resent] = http.calls()
      expect(header(resent, "berth-call")).toBe(header(first, "berth-call"))
      resent.resolve(json(true))
      await expect(pending).resolves.toBe(true)
      remote.dispose()
    })

    it("终端专线：权威报不通时断了不重连，报 online 立即重连", async () => {
      vi.useFakeTimers()
      const http = fakeRequest()
      const line = fakeLiveness()
      const remote = session(http, { liveness: line.liveness })
      line.push("online")
      await vi.advanceTimersByTimeAsync(0)
      FakeSocket.all[0].open(false)

      line.push("offline")
      FakeSocket.all[0].drop()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(FakeSocket.all).toHaveLength(1)

      line.push("online")
      await vi.advanceTimersByTimeAsync(0)
      expect(FakeSocket.all).toHaveLength(2)
      remote.dispose()
    })
  })
})
