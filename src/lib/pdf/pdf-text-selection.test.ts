import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { readSurfaceSelection } from "@/pointer/capture"
import type { PdfPageText } from "./pdf-text-engine"
import {
  attachPdfTextSelection,
  charNear,
  spanBetween,
} from "./pdf-text-selection"

const engine = vi.hoisted(() => ({
  text: null as PdfPageText | null,
  page: vi.fn(),
  close: vi.fn(async () => undefined),
}))
vi.mock("./pdf-text-engine", async (original) => ({
  ...(await original<typeof import("./pdf-text-engine")>()),
  openPdfText: () => ({
    loaded: () => engine.text ?? undefined,
    page: engine.page,
    read: async (_page: number, range: { start: number; count: number }) =>
      "abcdefghijklmnopqrstuvwxyz0123".substr(range.start, range.count),
    close: engine.close,
  }),
}))

/** 3 行、每行 10 个字，占页面 x 0.1–0.6、y 0–0.3；第 3 行只有 4 个字。 */
const PAGE: PdfPageText = {
  charCount: 24,
  charAt: (x, y) => {
    const row = Math.floor(y * 10)
    const column = Math.floor((x - 0.1) * 20)
    if (row < 0 || row > 2 || column < 0 || column >= (row === 2 ? 4 : 10))
      return null
    return row * 10 + column
  },
  wordAt: (index) => ({ start: index - (index % 5), count: 5 }),
  lineAt: (index) => ({ start: index - (index % 10), count: 10 }),
  rects: ({ start }) => [{ x: 0.1, y: start / 100, w: 0.5, h: 0.1 }],
}

describe("charNear", () => {
  it("takes the end of the line when the pointer is past it", () => {
    expect(charNear(PAGE, 0.95, 0.15, 0.12)).toBe(19)
    expect(charNear(PAGE, 0.01, 0.15, 0.5)).toBe(10)
    expect(charNear(PAGE, 0.5, 0.25, 0.12)).toBe(23)
  })
  it("finds nothing between paragraphs", () => {
    expect(charNear(PAGE, 0.3, 0.8, 0.12)).toBeNull()
  })
})

it("orders the ends of a selection whichever way it was dragged", () => {
  const a = { page: 1, from: 5, to: 9 }
  const b = { page: 1, from: 0, to: 4 }
  const next = { page: 2, from: 0, to: 0 }
  expect(spanBetween(a, b)).toEqual({ start: b, end: a })
  expect(spanBetween(next, a)).toEqual({ start: a, end: next })
})

describe("attachPdfTextSelection", () => {
  let container: HTMLElement
  let detach: () => void
  let selection: ReturnType<typeof attachPdfTextSelection>

  beforeEach(() => {
    engine.text = PAGE
    engine.page.mockReset().mockImplementation(async () => PAGE)
    container = document.body.appendChild(document.createElement("div"))
    container.innerHTML = `<div class="page" data-page-number="1"><a href="https://example.com/">link</a></div>`
    const page = container.querySelector<HTMLElement>(".page")!
    page.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 1000)
    container.getBoundingClientRect = () => new DOMRect(0, 0, 1000, 1000)
    selection = attachPdfTextSelection(
      { container, eventBus: { on: vi.fn(), off: vi.fn() } },
      { getData: async () => new Uint8Array() }
    )
    detach = selection.detach
  })
  afterEach(() => {
    detach()
    container.remove()
  })

  const mouse = (type: string, x: number, y: number, init = {}) => {
    const event = new MouseEvent(type, {
      clientX: x,
      clientY: y,
      bubbles: true,
      cancelable: true,
      detail: 1,
      ...init,
    })
    container.querySelector("a")!.dispatchEvent(event)
    return event
  }
  const drag = (from: [number, number], to: [number, number], init = {}) => {
    mouse("mousedown", ...from, init)
    mouse("mousemove", ...to, init)
    mouse("mouseup", ...to, init)
  }
  const selected = () => readSurfaceSelection(container)?.text ?? null
  const settle = () => new Promise((resolve) => setTimeout(resolve))

  it("selects exactly from press to release, and copies it", async () => {
    drag([125, 50], [325, 150])
    await settle()
    expect(selected()).toBe("abcdefghijklmno")
    expect(selection.getGeometry()?.pages.get(1)).toHaveLength(1)
    const event = new Event("copy", { cancelable: true }) as ClipboardEvent
    const setData = vi.fn()
    Object.assign(event, { clipboardData: { setData } })
    document.dispatchEvent(event)
    expect(setData).toHaveBeenCalledWith("text/plain", "abcdefghijklmno")
  })

  it("starts nothing from a blank area, and a click there clears", async () => {
    drag([125, 50], [325, 150])
    await settle()
    drag([500, 800], [325, 150])
    await settle()
    expect(selected()).toBeNull()
    expect(container.querySelector(".berth-pdf-selection")).toBeNull()
  })

  it("stays where it was over blank space, and a plain click selects nothing", async () => {
    mouse("mousedown", 125, 50)
    mouse("mousemove", 325, 150)
    mouse("mousemove", 325, 800)
    mouse("mouseup", 325, 800)
    await settle()
    expect(selected()).toBe("abcdefghijklmno")
    mouse("mousedown", 200, 50)
    mouse("mouseup", 200, 50)
    await settle()
    expect(selected()).toBeNull()
  })

  it("selects a word, a line, and extends with shift", async () => {
    mouse("mousedown", 125, 150, { detail: 2 })
    mouse("mouseup", 125, 150)
    await settle()
    expect(selected()).toBe("klmno")
    mouse("mousedown", 125, 150, { detail: 3 })
    mouse("mouseup", 125, 150)
    await settle()
    expect(selected()).toBe("klmnopqrst")
    drag([125, 250], [125, 250], { shiftKey: true })
    await settle()
    expect(selected()).toBe("klmnopqrstu")
  })

  it("does not follow a link when text was dragged from it", () => {
    drag([125, 50], [325, 150])
    expect(mouse("click", 325, 150).defaultPrevented).toBe(true)
  })

  it("reads a page as soon as the pointer is over it", () => {
    engine.text = null
    mouse("mouseover", 125, 50)
    expect(engine.page).toHaveBeenCalledWith(1)
  })

  it("finishes a drag that ended before the engine was ready", async () => {
    engine.text = null
    let ready = () => {}
    engine.page.mockImplementation(
      () =>
        new Promise((resolve) => {
          ready = () => {
            engine.text = PAGE
            resolve(PAGE)
          }
        })
    )
    drag([125, 50], [325, 150])
    await settle()
    expect(selected()).toBeNull()
    ready()
    await settle()
    expect(selected()).toBe("abcdefghijklmno")
  })

  it("leaves selecting to the browser when the engine cannot open the file", async () => {
    engine.text = null
    engine.page.mockRejectedValue(new Error("bad file"))
    const log = vi.spyOn(console, "error").mockImplementation(() => {})
    expect(mouse("mousedown", 125, 50).defaultPrevented).toBe(true)
    await settle()
    expect(mouse("mousedown", 125, 50).defaultPrevented).toBe(false)
    log.mockRestore()
  })
})
