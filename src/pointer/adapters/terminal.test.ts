import { afterEach, beforeEach, describe, expect, it } from "vitest"

import { resetTabStore, useTabStore } from "@/stores/tab-store"
import {
  resetTerminalRuntimeStore,
  useTerminalRuntimeStore,
} from "@/stores/terminal-runtime-store"

import {
  bindTerminalPointer,
  readTerminalSourceIdentity,
  selectionFromTerminal,
  terminalPaneSession,
} from "./terminal"

function resetStores() {
  resetTerminalRuntimeStore()
  resetTabStore()
}

describe("terminalPaneSession", () => {
  it("uses the folder id for project terminals", () => {
    expect(terminalPaneSession({ folderId: 7, terminalId: "term-1" })).toBe("7")
  })

  it("mirrors the personal terminald session name", () => {
    expect(
      terminalPaneSession({ folderId: null, terminalId: "ab/cd.ef" })
    ).toBe("berth-terminal-ab_cd_ef")
  })
})

describe("readTerminalSourceIdentity", () => {
  beforeEach(resetStores)
  afterEach(resetStores)

  it("returns null until a backend id exists", () => {
    expect(readTerminalSourceIdentity("term-1")).toBeNull()
  })

  it("points at the terminald backend, window name, and pane 0", () => {
    useTerminalRuntimeStore.setState({
      sessions: {
        "term-1": {
          terminalId: "term-1",
          backendInstanceId: "backend-a",
          lastKnownCwd: "/repo",
        },
      },
    } as never)
    useTabStore.setState({
      rawTabs: [
        {
          kind: "terminal",
          id: "terminal:term-1",
          terminalId: "term-1",
          backendInstanceId: "backend-a",
          folderId: 7,
          title: "codex",
          initialCwd: "/repo",
          shell: "/bin/bash",
          detachedFolderLabel: null,
          detachedFolderPath: null,
          isPinned: true,
        },
      ],
    })

    expect(readTerminalSourceIdentity("term-1")).toEqual({
      type: "terminal",
      backendInstanceId: "backend-a",
      terminalId: "term-1",
      pane: { session: "7", window: "term-1", index: 0 },
      cwd: "/repo",
      title: "codex",
    })
  })
})

describe("selectionFromTerminal", () => {
  it("keeps the excerpt and identity without making the surface editable", () => {
    const identity = {
      type: "terminal" as const,
      backendInstanceId: "backend-a",
      terminalId: "term-1",
      pane: { session: "7", window: "term-1", index: 0 },
    }
    expect(selectionFromTerminal({ excerpt: "npm test", identity })).toEqual({
      excerpt: "npm test",
      editable: false,
      source: { identity, excerpt: "npm test" },
    })
    expect(selectionFromTerminal({ excerpt: "   ", identity })).toBeNull()
  })
})

describe("bindTerminalPointer", () => {
  it("reports xterm selection onto an owned pointer surface", () => {
    const host = document.createElement("div")
    document.body.appendChild(host)
    let selection = "ls"
    const listeners: Array<() => void> = []
    const reports: unknown[] = []
    const dispose = bindTerminalPointer({
      host,
      term: {
        getSelection: () => selection,
        onSelectionChange: (listener) => {
          listeners.push(listener)
          return { dispose: () => undefined }
        },
      },
      getIdentity: () => ({
        type: "terminal",
        backendInstanceId: "backend-a",
        terminalId: "term-1",
        pane: { session: "7", window: "term-1", index: 0 },
      }),
      getPointer: () => ({
        reportSelection: (value) => {
          reports.push(value)
        },
      }),
    })

    expect(host.getAttribute("data-pointer-surface")).toBe("")
    expect(host.getAttribute("data-pointer-mode")).toBe("terminal")
    expect(host.getAttribute("data-terminal-mouse-tracking")).toBeNull()
    expect(reports[0]).toMatchObject({ excerpt: "ls" })
    selection = "npm test"
    listeners[0]?.()
    expect(reports[reports.length - 1]).toMatchObject({ excerpt: "npm test" })
    host.dispatchEvent(
      new PointerEvent("pointerdown", { button: 2, bubbles: true })
    )
    expect(reports[reports.length - 1]).toMatchObject({ excerpt: "npm test" })
    dispose()
    expect(reports[reports.length - 1]).toBeNull()
    host.remove()
  })

  it("passes plain right-click through to TUI when mouse tracking is enabled", () => {
    const host = document.createElement("div")
    const xtermScreen = document.createElement("div")
    host.appendChild(xtermScreen)
    document.body.appendChild(host)

    let selection = ""
    const listeners: Array<() => void> = []
    const reports: unknown[] = []
    let childPointerDowns = 0
    let childMouseDowns = 0
    xtermScreen.addEventListener("pointerdown", () => {
      childPointerDowns += 1
    })
    xtermScreen.addEventListener("mousedown", () => {
      childMouseDowns += 1
    })

    const dispose = bindTerminalPointer({
      host,
      term: {
        getSelection: () => selection,
        onSelectionChange: (listener) => {
          listeners.push(listener)
          return { dispose: () => undefined }
        },
      },
      getIdentity: () => ({
        type: "terminal",
        backendInstanceId: "backend-a",
        terminalId: "term-1",
        pane: { session: "7", window: "term-1", index: 0 },
      }),
      getPointer: () => ({
        reportSelection: (value) => {
          reports.push(value)
        },
      }),
      isMouseTracking: () => true,
    })

    expect(host.getAttribute("data-pointer-mode")).toBe("terminal")
    expect(host.getAttribute("data-terminal-mouse-tracking")).toBe("true")
    expect(reports).toHaveLength(0)

    // 鼠标追踪模式下无真实选区的 onSelectionChange 不触发额外上报
    listeners[0]?.()
    expect(reports).toHaveLength(0)

    // 普通右键直接放行给 xterm / TUI，不拦截也不强制上报
    selection = "tui line"
    xtermScreen.dispatchEvent(
      new PointerEvent("pointerdown", { button: 2, bubbles: true })
    )
    xtermScreen.dispatchEvent(
      new MouseEvent("mousedown", { button: 2, bubbles: true })
    )
    expect(childPointerDowns).toBe(1)
    expect(childMouseDowns).toBe(1)
    expect(reports).toHaveLength(0)

    dispose()
    expect(host.getAttribute("data-terminal-mouse-tracking")).toBeNull()
    host.remove()
  })

  it("forces selection report and blocks xterm propagation on Shift+right-click during mouse tracking", () => {
    const host = document.createElement("div")
    const xtermScreen = document.createElement("div")
    host.appendChild(xtermScreen)
    document.body.appendChild(host)

    let tracking = false
    let selection = "forced excerpt"
    const reports: unknown[] = []
    let childPointerDowns = 0
    let childMouseDowns = 0
    xtermScreen.addEventListener("pointerdown", () => {
      childPointerDowns += 1
    })
    xtermScreen.addEventListener("mousedown", () => {
      childMouseDowns += 1
    })

    const dispose = bindTerminalPointer({
      host,
      term: {
        getSelection: () => selection,
        onSelectionChange: () => ({ dispose: () => undefined }),
      },
      getIdentity: () => ({
        type: "terminal",
        backendInstanceId: "backend-a",
        terminalId: "term-1",
        pane: { session: "7", window: "term-1", index: 0 },
      }),
      getPointer: () => ({
        reportSelection: (value) => {
          reports.push(value)
        },
      }),
      isMouseTracking: () => tracking,
    })

    expect(host.getAttribute("data-terminal-mouse-tracking")).toBeNull()

    // 动态切到全屏 TUI 鼠标追踪模式
    tracking = true
    selection = "copied from tui"
    xtermScreen.dispatchEvent(
      new PointerEvent("pointerdown", {
        button: 2,
        shiftKey: true,
        bubbles: true,
      })
    )
    xtermScreen.dispatchEvent(
      new MouseEvent("mousedown", {
        button: 2,
        shiftKey: true,
        bubbles: true,
      })
    )

    expect(host.getAttribute("data-terminal-mouse-tracking")).toBe("true")
    expect(childPointerDowns).toBe(0)
    expect(childMouseDowns).toBe(0)
    expect(reports[reports.length - 1]).toMatchObject({
      excerpt: "copied from tui",
    })

    dispose()
    host.remove()
  })
})
