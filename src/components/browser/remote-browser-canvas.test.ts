import { describe, expect, it } from "vitest"
import {
  mapContainPoint,
  parseBrowserStreamFrame,
} from "./remote-browser-canvas"

describe("mapContainPoint", () => {
  it("maps coordinates accurately when letterboxed vertically (portrait container, landscape frame)", () => {
    // 手机竖屏框 400x800，宿主画面 1000x500（比例 2:1）
    // 实际图像绘制区域：宽 400，高 200，居中在 top=300..500
    const rect = { left: 0, top: 0, width: 400, height: 800 }
    // 上下留白区域返回 null
    expect(mapContainPoint(200, 100, rect, 1000, 500)).toBeNull()
    expect(mapContainPoint(200, 600, rect, 1000, 500)).toBeNull()
    // 图像左上角、中心、右下角
    expect(mapContainPoint(0, 300, rect, 1000, 500)).toEqual({ x: 0, y: 0 })
    expect(mapContainPoint(200, 400, rect, 1000, 500)).toEqual({
      x: 500,
      y: 250,
    })
    expect(mapContainPoint(400, 500, rect, 1000, 500)).toEqual({
      x: 1000,
      y: 500,
    })
  })

  it("maps coordinates accurately when pillarboxed horizontally (wide container, tall frame)", () => {
    // 宽框 800x400，宿主画面 500x1000（比例 1:2）
    // 实际图像绘制区域：高 400，宽 200，居中在 left=300..500
    const rect = { left: 10, top: 20, width: 800, height: 400 }
    expect(mapContainPoint(100, 220, rect, 500, 1000)).toBeNull()
    expect(mapContainPoint(310, 20, rect, 500, 1000)).toEqual({ x: 0, y: 0 })
    expect(mapContainPoint(410, 220, rect, 500, 1000)).toEqual({
      x: 250,
      y: 500,
    })
    expect(mapContainPoint(510, 420, rect, 500, 1000)).toEqual({
      x: 500,
      y: 1000,
    })
  })
})

describe("parseBrowserStreamFrame", () => {
  it("parses header length, JSON metadata, and raw image payload", () => {
    const header = new TextEncoder().encode(
      JSON.stringify({
        w: 1440,
        h: 900,
        url: "https://example.com",
        title: "Example",
        mime: "image/jpeg",
      })
    )
    const image = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
    const buf = new ArrayBuffer(4 + header.byteLength + image.byteLength)
    new DataView(buf).setUint32(0, header.byteLength, false)
    new Uint8Array(buf, 4, header.byteLength).set(header)
    new Uint8Array(buf, 4 + header.byteLength).set(image)

    const parsed = parseBrowserStreamFrame(buf)
    expect(parsed).not.toBeNull()
    expect(parsed?.width).toBe(1440)
    expect(parsed?.height).toBe(900)
    expect(parsed?.url).toBe("https://example.com")
    expect(parsed?.title).toBe("Example")
    expect(parsed?.mime).toBe("image/jpeg")
    expect(Array.from(parsed?.bytes ?? [])).toEqual(Array.from(image))
  })

  it("rejects truncated or malformed frames", () => {
    expect(parseBrowserStreamFrame(new ArrayBuffer(2))).toBeNull()
    const badLen = new ArrayBuffer(8)
    new DataView(badLen).setUint32(0, 999, false)
    expect(parseBrowserStreamFrame(badLen)).toBeNull()
  })
})
