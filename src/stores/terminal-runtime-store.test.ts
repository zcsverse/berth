import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  EventQueue,
  type TerminalAttachment,
  type TerminalSnapshot,
  type TerminalStream,
  type TerminalStreamEvent,
} from "@/lib/terminal/terminal-stream"
import {
  __setTerminalStreamForTests,
  resetTerminalRuntimeStore,
  useTerminalRuntimeStore,
} from "./terminal-runtime-store"
import { useTabStore } from "./tab-store"
import { deviceTerminalId } from "@/lib/transport/device"

const bytes = (text: string) => new TextEncoder().encode(text)
const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

function snapshot(terminalId: string): TerminalSnapshot {
  return {
    terminalId,
    backendInstanceId: "backend-test",
    sequence: 10,
    rows: 24,
    cols: 80,
    ansi: bytes("prompt> "),
    historyTruncated: false,
    status: "running",
    exitCode: null,
    exitedAt: null,
    lastKnownCwd: "/tmp",
  }
}

function fakeStream(withOutputAck = true) {
  const writes: Array<{ sequence: number; data: string }> = []
  const resizes: Array<{ sequence: number; rows: number; cols: number }> = []
  const applied: number[] = []
  const attachments: Array<{
    push: (event: TerminalStreamEvent) => void
    detachCalls: number
  }> = []

  const stream: TerminalStream = {
    async attach(input) {
      const queue: TerminalStreamEvent[] = []
      const waiters: Array<
        (result: IteratorResult<TerminalStreamEvent>) => void
      > = []
      let detached = false
      const state = {
        push(event: TerminalStreamEvent) {
          const waiter = waiters.shift()
          if (waiter) waiter({ value: event, done: false })
          else queue.push(event)
        },
        detachCalls: 0,
      }
      attachments.push(state)
      const attachment: TerminalAttachment = {
        snapshot: snapshot(input.terminalId),
        events: {
          [Symbol.asyncIterator]() {
            return {
              next: () => {
                const event = queue.shift()
                if (event) return Promise.resolve({ value: event, done: false })
                if (detached) {
                  return Promise.resolve({
                    value: undefined as never,
                    done: true,
                  })
                }
                return new Promise((resolve) => waiters.push(resolve))
              },
            }
          },
        },
        async write(sequence, data) {
          writes.push({
            sequence,
            data: new TextDecoder().decode(data),
          })
        },
        async resize(sequence, rows, cols) {
          resizes.push({ sequence, rows, cols })
          return { ...snapshot(input.terminalId), rows, cols }
        },
        async detach() {
          state.detachCalls += 1
          detached = true
          for (const waiter of waiters.splice(0)) {
            waiter({ value: undefined as never, done: true })
          }
        },
      }
      if (withOutputAck) {
        attachment.outputApplied = (sequence) => {
          applied.push(sequence)
        }
      }
      return attachment
    },
  }
  return { stream, writes, resizes, applied, attachments }
}

beforeEach(() => {
  resetTerminalRuntimeStore()
  __setTerminalStreamForTests(null)
  useTabStore.setState({ tabs: [] })
})

afterEach(() => {
  resetTerminalRuntimeStore()
  __setTerminalStreamForTests(null)
})

describe("terminal-runtime-store personal console", () => {
  it("re-attaches after the host reports the attachment disconnected", async () => {
    // 第二道防线：订阅被拆后 resize 返回 transport_disconnected，不能永远停在断开。
    const fake = fakeStream()
    let attachCalls = 0
    const stream: TerminalStream = {
      async attach(input) {
        attachCalls += 1
        const attachment = await fake.stream.attach(input)
        if (attachCalls === 1) {
          attachment.resize = async () => {
            throw {
              code: "terminal_transport_disconnected",
              message: "attachment is no longer subscribed",
            }
          }
        }
        return attachment
      },
    }
    __setTerminalStreamForTests(stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    await actions.resize("t1", 30, 100)
    for (let i = 0; i < 5; i += 1) await tick()

    expect(attachCalls).toBe(2)
    expect(useTerminalRuntimeStore.getState().sessions.t1?.status).toBe(
      "connected"
    )
  })

  it("forwards view visibility to the attachment and replays hidden after re-attach", async () => {
    // 宿主按每次 attach 记可见性、默认可见：隐藏要转给当前 attachment，重新 attach 后补报。
    const fake = fakeStream()
    const reports: Array<{ attach: number; visible: boolean }> = []
    let attachCalls = 0
    const stream: TerminalStream = {
      async attach(input) {
        attachCalls += 1
        const attach = attachCalls
        const attachment = await fake.stream.attach(input)
        attachment.setVisible = (visible) => reports.push({ attach, visible })
        return attachment
      },
    }
    __setTerminalStreamForTests(stream)
    const actions = useTerminalRuntimeStore.getState()

    actions.setVisible("t1", false)
    await actions.attachTerminal("t1")
    expect(reports).toEqual([{ attach: 1, visible: false }])

    actions.setVisible("t1", false)
    actions.setVisible("t1", true)
    actions.setVisible("t1", false)
    expect(reports.slice(1)).toEqual([
      { attach: 1, visible: true },
      { attach: 1, visible: false },
    ])

    await actions.attachTerminal("t1", { freshSnapshot: true })
    expect(reports.at(-1)).toEqual({ attach: 2, visible: false })
  })

  it("re-attaches when a lost input sequence makes later writes out of order", async () => {
    // 某个序号没被宿主接收后，之后每次写入都乱序：不能一直失败到刷新页面。
    const fake = fakeStream()
    let attachCalls = 0
    const stream: TerminalStream = {
      async attach(input) {
        attachCalls += 1
        const attachment = await fake.stream.attach(input)
        if (attachCalls === 1) {
          attachment.write = async () => {
            throw { code: "input_out_of_order", message: "out of order" }
          }
        }
        return attachment
      },
    }
    __setTerminalStreamForTests(stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    actions.sendInput("t1", "a")
    for (let i = 0; i < 5; i += 1) await tick()

    expect(attachCalls).toBe(2)
    expect(useTerminalRuntimeStore.getState().sessions.t1?.status).toBe(
      "connected"
    )
  })

  it("waits for the previous detach before re-attaching the same client", async () => {
    // Host 按 client id 拆订阅：旧 detach 晚于新 attach 落地会拆掉新订阅。
    const fake = fakeStream()
    let releaseDetach!: () => void
    const detachHeld = new Promise<void>((resolve) => {
      releaseDetach = resolve
    })
    let attachCalls = 0
    const stream: TerminalStream = {
      async attach(input) {
        attachCalls += 1
        const attachment = await fake.stream.attach(input)
        const detach = attachment.detach.bind(attachment)
        attachment.detach = async () => {
          await detachHeld
          await detach()
        }
        return attachment
      },
    }
    __setTerminalStreamForTests(stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    const retry = actions.retrySnapshot("t1", "resync_required")
    await tick()
    expect(attachCalls).toBe(1)

    releaseDetach()
    await retry
    expect(attachCalls).toBe(2)
    expect(useTerminalRuntimeStore.getState().sessions.t1?.status).toBe(
      "connected"
    )
  })

  it("accepts input immediately without a control handshake", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    actions.sendInput("t1", "a")
    actions.sendInput("t1", "b")
    await tick()

    expect(fake.writes.map((write) => write.data).join("")).toBe("ab")
    expect(fake.writes.map((write) => write.sequence)).toEqual([1, 2])
  })

  it("本机终端与设备终端都一次发出所有分块、不等回执，输入顺序不变", async () => {
    for (const terminalId of ["t1", deviceTerminalId(2, "t1")]) {
      resetTerminalRuntimeStore()
      const fake = fakeStream()
      const pending: Array<() => void> = []
      const stream: TerminalStream = {
        async attach(input) {
          const attachment = await fake.stream.attach(input)
          const write = attachment.write
          attachment.write = async (sequence, data) => {
            await write(sequence, data)
            await new Promise<void>((resolve) => pending.push(resolve))
          }
          return attachment
        },
      }
      __setTerminalStreamForTests(stream)
      const actions = useTerminalRuntimeStore.getState()
      await actions.attachTerminal(terminalId)

      // 超过单块上限（32 KiB）拆成两块：第一块未回执时第二块已发出。
      const paste = "a".repeat(32 * 1024) + "b"
      actions.sendInput(terminalId, paste)
      actions.sendInput(terminalId, "c")
      await tick()
      expect(fake.writes.map((write) => write.sequence)).toEqual([1, 2])
      expect(pending).toHaveLength(2)

      for (const resolve of pending.splice(0)) resolve()
      await tick()
      expect(fake.writes.map((write) => write.sequence)).toEqual([1, 2, 3])
      expect(fake.writes.map((write) => write.data).join("")).toBe(paste + "c")
      for (const resolve of pending.splice(0)) resolve()
    }
  })

  it("forwards raw terminal control sequences unchanged", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    actions.sendInput("t1", "\x1b[A")
    await tick()

    expect(fake.writes.map((write) => write.data).join("")).toBe("\x1b[A")
  })

  it("keeps the backend detail when attach fails", async () => {
    const fake = fakeStream()
    fake.stream.attach = async () => {
      throw new Error(
        JSON.stringify({
          code: "task_execution_failed",
          message: "Failed to create terminal session",
          detail: "upgrade and restart the berth daemon",
        })
      )
    }
    __setTerminalStreamForTests(fake.stream)

    await useTerminalRuntimeStore.getState().attachTerminal("t1")

    expect(useTerminalRuntimeStore.getState().sessions.t1).toMatchObject({
      status: "degraded",
      errorMessage: "upgrade and restart the berth daemon",
    })
  })

  it("keeps the tab disconnected while termd is unavailable and clears it only when the terminal is gone", async () => {
    const fake = fakeStream()
    let failure = "terminal_runtime_unavailable"
    fake.stream.attach = async () => {
      throw new Error(JSON.stringify({ code: failure, message: "x" }))
    }
    __setTerminalStreamForTests(fake.stream)
    const closeTab = vi.fn()
    useTabStore.setState({
      closeTab,
      tabs: [
        {
          kind: "terminal",
          id: "tab-1",
          terminalId: "t1",
          backendInstanceId: "backend-test",
          folderId: null,
          title: "Terminal",
          initialCwd: "/tmp",
          shell: "bash",
          detachedFolderLabel: null,
          detachedFolderPath: null,
          isPinned: false,
        },
      ],
    })

    await useTerminalRuntimeStore.getState().attachTerminal("t1")

    expect(closeTab).not.toHaveBeenCalled()
    expect(useTerminalRuntimeStore.getState().sessions.t1).toMatchObject({
      status: "disconnected",
      errorMessage: null,
    })

    // termd 恢复后重新 attach，终端确实没了才清理标签。
    failure = "terminal_not_found"
    await useTerminalRuntimeStore
      .getState()
      .retrySnapshot("t1", "runtime_available")

    expect(closeTab).toHaveBeenCalledWith("tab-1")
    expect(useTerminalRuntimeStore.getState().sessions.t1).toBeUndefined()
  })

  it("uses one operation sequence for writes and resizes", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    actions.sendInput("t1", "x")
    const resizeSnapshot = await actions.resize("t1", 30, 100)
    await tick()

    expect(fake.writes[0]?.sequence).toBe(1)
    expect(fake.resizes).toEqual([{ sequence: 2, rows: 30, cols: 100 }])
    expect(fake.applied).toContain(10)
    expect(resizeSnapshot).toMatchObject({ rows: 30, cols: 100 })
    expect(
      useTerminalRuntimeStore.getState().sessions.t1?.snapshot
    ).toMatchObject({ rows: 24, cols: 80 })
  })

  it("does not mark a resize acknowledgement as a repaint snapshot", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    const before =
      useTerminalRuntimeStore.getState().sessions.t1?.snapshotRevision
    await actions.resize("t1", 30, 100)

    expect(
      useTerminalRuntimeStore.getState().sessions.t1?.snapshotRevision
    ).toBe(before)
  })

  it("coalesces same-tick resizes to the latest grid with one sequence", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")

    const first = actions.resize("t1", 20, 80)
    const second = actions.resize("t1", 24, 100)
    const third = actions.resize("t1", 30, 120)
    await Promise.all([first, second, third])

    expect(fake.resizes).toEqual([{ sequence: 1, rows: 30, cols: 120 }])
  })

  it("coalesces resizes staged during an in-flight resize into one follow-up", async () => {
    const fake = fakeStream()
    const releaseGates: Array<() => void> = []
    const originalAttach = fake.stream.attach.bind(fake.stream)
    fake.stream.attach = async (input) => {
      const attachment = await originalAttach(input)
      const realResize = attachment.resize.bind(attachment)
      attachment.resize = (sequence, rows, cols) =>
        new Promise((resolve, reject) => {
          releaseGates.push(() => {
            void realResize(sequence, rows, cols).then(resolve, reject)
          })
        })
      return attachment
    }
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")

    const first = actions.resize("t1", 20, 80)
    await tick()
    expect(releaseGates).toHaveLength(1)

    const second = actions.resize("t1", 24, 100)
    const third = actions.resize("t1", 30, 120)
    releaseGates[0]?.()
    await first
    await tick()
    expect(releaseGates).toHaveLength(2)
    releaseGates[1]?.()
    await Promise.all([second, third])

    expect(fake.resizes).toEqual([
      { sequence: 1, rows: 20, cols: 80 },
      { sequence: 2, rows: 30, cols: 120 },
    ])
  })

  it("keeps the attachment alive when only the output view is unbound", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    actions.setOutputSink("t1", vi.fn())
    actions.setOutputSink("t1", null)

    expect(fake.attachments[0]?.detachCalls).toBe(0)
    expect(useTerminalRuntimeStore.getState().sessions.t1).toBeTruthy()
  })

  it("pastes through the current xterm surface after identity fences", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()
    const paste = vi.fn()
    useTabStore.setState({
      activeTabId: "tab-1",
      tabs: [
        {
          kind: "terminal",
          id: "tab-1",
          terminalId: "t1",
          backendInstanceId: "backend-test",
          folderId: null,
          title: "Terminal",
          initialCwd: "/tmp",
          shell: "bash",
          detachedFolderLabel: null,
          detachedFolderPath: null,
          isPinned: false,
        },
      ],
    })

    await actions.attachTerminal("t1")
    actions.setSurfacePasteAdapter("t1", paste)
    await expect(
      actions.pasteText("t1", "a\u0000\r\nb", {
        submit: false,
        source: "document-context",
        tabId: "tab-1",
        backendInstanceId: "backend-test",
      })
    ).resolves.toEqual({ ok: true })
    expect(paste).toHaveBeenCalledOnce()
    expect(paste).toHaveBeenCalledWith("a\nb")
    expect(fake.writes).toHaveLength(0)
  })

  it("keeps a replacement surface registered when the old view unmounts", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()
    const oldPaste = vi.fn()
    const currentPaste = vi.fn()
    useTabStore.setState({
      activeTabId: "tab-1",
      tabs: [
        {
          kind: "terminal",
          id: "tab-1",
          terminalId: "t1",
          backendInstanceId: "backend-test",
          folderId: null,
          title: "Terminal",
          initialCwd: "/tmp",
          shell: "bash",
          detachedFolderLabel: null,
          detachedFolderPath: null,
          isPinned: false,
        },
      ],
    })

    await actions.attachTerminal("t1")
    const disposeOld = actions.setSurfacePasteAdapter("t1", oldPaste)
    actions.setSurfacePasteAdapter("t1", currentPaste)
    disposeOld()

    await expect(
      actions.pasteText("t1", "safe", {
        submit: false,
        source: "document-context",
        tabId: "tab-1",
        backendInstanceId: "backend-test",
      })
    ).resolves.toEqual({ ok: true })
    expect(oldPaste).not.toHaveBeenCalled()
    expect(currentPaste).toHaveBeenCalledWith("safe")
  })

  it("does not let an old view cleanup clear a replacement output sink", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()
    const staleSink = vi.fn((_data: Uint8Array, applied: () => void) => {
      applied()
    })
    const currentSink = vi.fn((_data: Uint8Array, applied: () => void) => {
      applied()
    })

    await actions.attachTerminal("t1")
    const disposeStaleSink = actions.setOutputSink("t1", staleSink)
    actions.activateOutputSink("t1")
    const generation =
      useTerminalRuntimeStore.getState().sessions.t1?.attachmentGeneration

    // A replacement surface binds before React runs the old surface's cleanup.
    const disposeCurrentSink = actions.setOutputSink("t1", currentSink)
    disposeStaleSink()
    actions.activateOutputSink("t1", generation)
    fake.attachments[0]?.push({
      type: "output",
      terminalId: "t1",
      sequenceStart: 11,
      sequence: 11,
      data: bytes("current-surface"),
    })
    await tick()

    expect(staleSink).not.toHaveBeenCalled()
    expect(currentSink).toHaveBeenCalledOnce()
    disposeCurrentSink()
  })

  it("rejects changed, disconnected, mismatched, and missing surfaces", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()
    const options = {
      submit: false as const,
      source: "document-context" as const,
      tabId: "tab-1",
      backendInstanceId: "backend-test",
    }

    await actions.attachTerminal("t1")
    expect(await actions.pasteText("t1", "x", options)).toEqual({
      ok: false,
      reason: "target-changed",
    })

    useTabStore.setState({
      activeTabId: "tab-1",
      tabs: [
        {
          kind: "terminal",
          id: "tab-1",
          terminalId: "t1",
          backendInstanceId: "other",
          folderId: null,
          title: "Terminal",
          initialCwd: "/tmp",
          shell: "bash",
          detachedFolderLabel: null,
          detachedFolderPath: null,
          isPinned: false,
        },
      ],
    })
    expect(await actions.pasteText("t1", "x", options)).toEqual({
      ok: false,
      reason: "backend-mismatch",
    })

    useTabStore.setState((state) => ({
      tabs: state.tabs.map((tab) =>
        tab.kind === "terminal"
          ? { ...tab, backendInstanceId: "backend-test" }
          : tab
      ),
    }))
    // No xterm surface: falls back to write-queue paste (must not fail as unsupported).
    await expect(actions.pasteText("t1", "x", options)).resolves.toEqual({
      ok: true,
    })
    await tick()
    expect(fake.writes.some((w) => w.data.includes("x"))).toBe(true)

    useTabStore.setState({ activeTabId: "another-tab" })
    expect(await actions.pasteText("t1", "x", options)).toEqual({
      ok: false,
      reason: "target-changed",
    })
    useTabStore.setState({ activeTabId: "tab-1" })

    actions.setSurfacePasteAdapter("t1", vi.fn())
    actions.markTransportDisconnected()
    expect(await actions.pasteText("t1", "x", options)).toEqual({
      ok: false,
      reason: "disconnected",
    })
  })

  it("pastes via write queue when surface adapter is missing", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()
    useTabStore.setState({
      activeTabId: "tab-1",
      tabs: [
        {
          kind: "terminal",
          id: "tab-1",
          terminalId: "t1",
          backendInstanceId: "backend-test",
          folderId: null,
          title: "Terminal",
          initialCwd: "/tmp",
          shell: "bash",
          detachedFolderLabel: null,
          detachedFolderPath: null,
          isPinned: false,
        },
      ],
    })
    await actions.attachTerminal("t1")
    // Intentionally no setSurfacePasteAdapter — simulates a hidden surface.
    await expect(
      actions.pasteText("t1", "hello from files", {
        submit: false,
        source: "document-context",
        tabId: "tab-1",
        backendInstanceId: "backend-test",
      })
    ).resolves.toEqual({ ok: true })
  })

  it("never lets a multi-line paste reach the PTY as separate Enter-submitted lines", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()
    useTabStore.setState({
      activeTabId: "tab-1",
      tabs: [
        {
          kind: "terminal",
          id: "tab-1",
          terminalId: "t1",
          backendInstanceId: "backend-test",
          folderId: null,
          title: "Terminal",
          initialCwd: "/tmp",
          shell: "bash",
          detachedFolderLabel: null,
          detachedFolderPath: null,
          isPinned: false,
        },
      ],
    })
    const options = {
      submit: false as const,
      source: "document-context" as const,
      tabId: "tab-1",
      backendInstanceId: "backend-test",
    }
    await actions.attachTerminal("t1")

    // 无界面兜底写 PTY：多行拒绝，单行照常
    expect(await actions.pasteText("t1", "line 1\nline 2", options)).toEqual({
      ok: false,
      reason: "unsafe-multiline",
    })
    await tick()
    expect(fake.writes).toHaveLength(0)
    expect(await actions.pasteText("t1", "one line", options)).toEqual({
      ok: true,
    })

    // 界面在但终端未开 bracketed paste：adapter 拒绝
    actions.setSurfacePasteAdapter("t1", () => false)
    expect(await actions.pasteText("t1", "a\nb", options)).toEqual({
      ok: false,
      reason: "unsafe-multiline",
    })
  })

  it("reuses the live attachment when a terminal view mounts again", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    actions.setOutputSink("t1", null)
    await actions.attachTerminal("t1")

    expect(fake.attachments).toHaveLength(1)
    expect(fake.attachments[0]?.detachCalls).toBe(0)
  })

  it("publishes a newer attachment generation after reconnect", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    const firstGeneration =
      useTerminalRuntimeStore.getState().sessions.t1?.attachmentGeneration ?? 0

    actions.markTransportDisconnected()
    const disconnectedGeneration =
      useTerminalRuntimeStore.getState().sessions.t1?.attachmentGeneration ?? 0
    await actions.reattachAfterReconnect()
    const reattachedGeneration =
      useTerminalRuntimeStore.getState().sessions.t1?.attachmentGeneration ?? 0

    expect(disconnectedGeneration).toBeGreaterThan(firstGeneration)
    expect(reattachedGeneration).toBeGreaterThan(disconnectedGeneration)
    expect(fake.attachments).toHaveLength(2)
  })

  it("disconnects and reattaches only the given device's terminals", async () => {
    const fake = fakeStream()
    const attached: string[] = []
    __setTerminalStreamForTests({
      attach(input) {
        attached.push(input.terminalId)
        return fake.stream.attach(input)
      },
    })
    const on8 = deviceTerminalId(8, "a")
    const on9 = deviceTerminalId(9, "b")
    const actions = useTerminalRuntimeStore.getState()
    await actions.attachTerminal(on8)
    await actions.attachTerminal(on9)
    attached.length = 0

    actions.markTransportDisconnected(8)
    const { sessions } = useTerminalRuntimeStore.getState()
    expect(sessions[on8]?.status).toBe("disconnected")
    expect(sessions[on9]?.status).not.toBe("disconnected")

    await actions.reattachAfterReconnect(8)
    expect(attached).toEqual([on8])
  })

  it("does not return an in-flight resize from an old attachment", async () => {
    const fake = fakeStream()
    const releaseResize: Array<() => void> = []
    const originalAttach = fake.stream.attach.bind(fake.stream)
    fake.stream.attach = async (input) => {
      const attachment = await originalAttach(input)
      if (fake.attachments.length === 1) {
        const originalResize = attachment.resize.bind(attachment)
        attachment.resize = (sequence, rows, cols) =>
          new Promise<TerminalSnapshot>((resolve) => {
            releaseResize.push(() => {
              void originalResize(sequence, rows, cols).then(resolve)
            })
          })
      }
      return attachment
    }
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    const staleResize = actions.resize("t1", 30, 120)
    await tick()
    expect(releaseResize).toHaveLength(1)

    actions.markTransportDisconnected()
    await actions.reattachAfterReconnect()
    releaseResize.shift()?.()

    await expect(staleResize).resolves.toBeNull()
    expect(useTerminalRuntimeStore.getState().sessions.t1?.snapshot?.rows).toBe(
      24
    )
  })

  it("drops buffered output when a new attachment starts", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const painted: string[] = []
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    actions.setOutputSink("t1", (data, applied) => {
      painted.push(new TextDecoder().decode(data))
      applied()
    })
    actions.activateOutputSink("t1")
    actions.beginSnapshotPaint("t1")
    fake.attachments[0]?.push({
      type: "output",
      terminalId: "t1",
      sequenceStart: 11,
      sequence: 11,
      data: bytes("old-attachment"),
    })
    await tick()

    actions.markTransportDisconnected()
    await actions.reattachAfterReconnect()
    actions.activateOutputSink("t1")

    expect(painted).not.toContain("old-attachment")
  })

  it("applies contiguous output through the current view sink", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const sink = vi.fn((_data: Uint8Array, applied: () => void) => applied())
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    actions.setOutputSink("t1", sink)
    actions.activateOutputSink("t1")
    fake.attachments[0]?.push({
      type: "output",
      terminalId: "t1",
      sequenceStart: 11,
      sequence: 11,
      data: bytes("ready"),
    })
    await tick()

    expect(sink).toHaveBeenCalledOnce()
    expect(useTerminalRuntimeStore.getState().sessions.t1?.sequence).toBe(11)
  })

  it("keeps live sequence outside Zustand for ack-less desktop output", async () => {
    const fake = fakeStream(false)
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    actions.setOutputSink("t1", () => {})
    actions.activateOutputSink("t1")
    fake.attachments[0]?.push({
      type: "output",
      terminalId: "t1",
      sequenceStart: 11,
      sequence: 11,
      data: bytes("desktop-output"),
    })
    await tick()

    expect(useTerminalRuntimeStore.getState().sessions.t1?.sequence).toBe(10)
    fake.attachments[0]?.push({
      type: "output",
      terminalId: "t1",
      sequenceStart: 12,
      sequence: 12,
      data: bytes("next-output"),
    })
    await tick()
    expect(useTerminalRuntimeStore.getState().sessions.t1?.sequence).toBe(10)
  })

  it("keeps runtime output parked until snapshot painting is activated", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const sink = vi.fn((_data: Uint8Array, applied: () => void) => applied())
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    actions.setOutputSink("t1", sink)
    actions.activateOutputSink("t1")
    fake.attachments[0]?.push({
      type: "output",
      terminalId: "t1",
      sequenceStart: 11,
      sequence: 11,
      data: bytes("before"),
    })
    await tick()

    actions.beginSnapshotPaint("t1")
    fake.attachments[0]?.push({
      type: "output",
      terminalId: "t1",
      sequenceStart: 12,
      sequence: 12,
      data: bytes("during"),
    })
    await tick()

    expect(sink).toHaveBeenCalledOnce()
    actions.activateOutputSink("t1")
    expect(sink).toHaveBeenCalledTimes(2)
    expect(
      new TextDecoder().decode(sink.mock.calls[1]?.[0] ?? new Uint8Array())
    ).toBe("during")
  })

  it("replays output received while the terminal view was hidden", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    fake.attachments[0]?.push({
      type: "output",
      terminalId: "t1",
      sequenceStart: 11,
      sequence: 11,
      data: bytes("while-hidden"),
    })
    await tick()

    const painted: string[] = []
    actions.setOutputSink("t1", (data, applied) => {
      painted.push(new TextDecoder().decode(data))
      applied()
    })
    actions.activateOutputSink("t1")

    expect(painted).toEqual(["while-hidden"])
  })

  it("explicit detach removes the runtime session", async () => {
    const fake = fakeStream()
    __setTerminalStreamForTests(fake.stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("t1")
    await actions.detachTerminal("t1")

    expect(fake.attachments[0]?.detachCalls).toBe(1)
    expect(useTerminalRuntimeStore.getState().sessions.t1).toBeUndefined()
  })

  it("AC-B02: 远程设备终端自动启用 viewportOnly 并记录历史总行数与已加载行数", async () => {
    const attachInputs: Array<Parameters<TerminalStream["attach"]>[0]> = []
    const stream: TerminalStream = {
      attach: vi.fn(async (input) => {
        attachInputs.push(input)
        return {
          snapshot: {
            ...snapshot(input.terminalId),
            sequence: 100,
            historyTotalLines: 5000,
            historyIncludedLines: 24,
          },
          events: new EventQueue(),
          write: vi.fn(async () => {}),
          resize: vi.fn(async () => snapshot(input.terminalId)),
          captureHistory: vi.fn(async (beforeOffset, limit) => ({
            terminalId: input.terminalId,
            ansi: bytes("older-page"),
            linesReturned: limit ?? 500,
            totalHistoryLines: 5000,
            nextBeforeOffset: beforeOffset + (limit ?? 500),
            hasMore: true,
          })),
          detach: vi.fn(async () => {}),
        }
      }),
    }
    __setTerminalStreamForTests(stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("berth-device://2#term-5k")
    expect(attachInputs[0]?.viewportOnly).toBe(true)

    const session =
      useTerminalRuntimeStore.getState().sessions["berth-device://2#term-5k"]
    expect(session?.historyTotalLines).toBe(5000)
    expect(session?.historyLoadedLines).toBe(24)

    const page = await actions.captureHistoryPage(
      "berth-device://2#term-5k",
      500
    )
    expect(page?.linesReturned).toBe(500)
    expect(
      useTerminalRuntimeStore.getState().sessions["berth-device://2#term-5k"]
        ?.historyLoadedLines
    ).toBe(524)
  })

  it("AC-B05: 断线重连携带 sinceSeq 命中增量续传时不重绘屏幕并直接追加缺失输出", async () => {
    const attachInputs: Array<Parameters<TerminalStream["attach"]>[0]> = []
    const queues: Array<EventQueue<TerminalStreamEvent>> = []
    let callCount = 0
    const stream: TerminalStream = {
      attach: vi.fn(async (input) => {
        attachInputs.push(input)
        const queue = new EventQueue<TerminalStreamEvent>()
        queues.push(queue)
        callCount += 1
        if (callCount === 1) {
          return {
            snapshot: {
              ...snapshot(input.terminalId),
              backendInstanceId: "inst-A",
              sequence: 10,
            },
            events: queue,
            write: vi.fn(async () => {}),
            resize: vi.fn(async () => snapshot(input.terminalId)),
            detach: vi.fn(async () => {}),
          }
        }
        // 第二次重连命中 sinceSeq=11 续传：返回空 ansi + resumedFromSeq=11
        return {
          snapshot: {
            ...snapshot(input.terminalId),
            backendInstanceId: "inst-A",
            sequence: 11,
            ansi: new Uint8Array(),
            resumedFromSeq: 11,
          },
          events: queue,
          write: vi.fn(async () => {}),
          resize: vi.fn(async () => snapshot(input.terminalId)),
          detach: vi.fn(async () => {}),
        }
      }),
    }
    __setTerminalStreamForTests(stream)
    const actions = useTerminalRuntimeStore.getState()

    await actions.attachTerminal("berth-device://1#t1")
    const painted: string[] = []
    actions.setOutputSink("berth-device://1#t1", (data, applied) => {
      painted.push(new TextDecoder().decode(data))
      applied()
    })
    actions.activateOutputSink("berth-device://1#t1")

    // 断线前收到 sequence 11
    queues[0]!.push({
      type: "output",
      terminalId: "berth-device://1#t1",
      sequenceStart: 11,
      sequence: 11,
      data: bytes("before-disconnect"),
    })
    await tick()
    const revBefore =
      useTerminalRuntimeStore.getState().sessions["berth-device://1#t1"]
        ?.snapshotRevision

    // 模拟断网并重连
    actions.markTransportDisconnected()
    await actions.reattachAfterReconnect()

    expect(attachInputs[1]?.sinceSeq).toBe(11)
    expect(attachInputs[1]?.sinceBackendInstanceId).toBe("inst-A")
    // 命中续传：snapshotRevision 未递增（不触发 xterm 清屏重绘）
    expect(
      useTerminalRuntimeStore.getState().sessions["berth-device://1#t1"]
        ?.snapshotRevision
    ).toBe(revBefore)

    // 服务端紧随补发断线期间缺失的 2 KB 输出（sequence 12），直接写入当前屏幕
    const missedPayload = "x".repeat(2048)
    queues[1]!.push({
      type: "output",
      terminalId: "berth-device://1#t1",
      sequenceStart: 12,
      sequence: 12,
      data: bytes(missedPayload),
    })
    await tick()
    expect(painted).toEqual(["before-disconnect", missedPayload])
  })
})
