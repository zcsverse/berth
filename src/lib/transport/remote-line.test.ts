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
  open(resumed = false) {
    this.onopen?.()
    this.onmessage?.({ data: JSON.stringify({ resumed }) })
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
  hello(resumed: boolean) {
    for (const listener of this.listeners.get("hello") ?? [])
      listener({ data: JSON.stringify({ resumed }) })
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
  return createRemoteSession({
    base: () => "https://host",
    request: http.request,
    deliver: () => {},
    alive: () => true,
    onEvent: () => {},
    onReset: () => {},
    notice: () => {},
    ...overrides,
  })
}

describe("remote line", () => {
  beforeEach(() => {
    FakeSocket.all = []
    FakeEventSource.all = []
    vi.stubGlobal("WebSocket", FakeSocket)
    vi.stubGlobal("EventSource", FakeEventSource)
  })
  afterEach(() => {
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
    expect(header(again, "if-none-match")).toBe('"ab"')
    again.resolve(new Response(null, { status: 304 }))
    await expect(second).resolves.toEqual([{ terminalId: "t" }])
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
    expect(header(http.calls()[1], "if-none-match")).toBeUndefined()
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
    expect(header(again, "if-none-match")).toBe('"2mb"')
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
    expect(header(again, "if-none-match")).toBe(etag)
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

  it("a stalled terminal line rides out a relay hiccup; keys typed in it are not dropped as stale", async () => {
    vi.useFakeTimers()
    const http = fakeRequest()
    const remote = session(http)
    await vi.advanceTimersByTimeAsync(0)
    FakeSocket.all[0].open()
    void remote.call("terminal_attach_channel", {
      terminalId: "t",
      clientId: "c",
      onOutput: "__CHANNEL__:7",
    })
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

    const contextPromise = remote.call("set_current_document_context", {
      request: { conversationId: 1, kind: "diff", content: "x" },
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
})
