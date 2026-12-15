"use strict"

const test = require("node:test")
const assert = require("node:assert/strict")
const {
  TRAY_TEMPLATE_ICON_NAME,
  tintMonochromeBgra,
  padBgraToSquare,
  createTrayIcon,
} = require("./tray-icon.cjs")

function createFakeImage({ width, height, bitmap, empty = false }) {
  const representations = []
  let templateImage = false
  return {
    width,
    height,
    bitmap,
    representations,
    get isTemplateImage() {
      return templateImage
    },
    isEmpty() {
      return empty
    },
    getSize() {
      return { width: this.width, height: this.height }
    },
    resize({ width: w, height: h }) {
      return createFakeImage({
        width: w,
        height: h,
        bitmap: Buffer.alloc(w * h * 4),
      })
    },
    toPNG() {
      return Buffer.from(`png:${this.width}x${this.height}`)
    },
    toBitmap() {
      return this.bitmap
    },
    addRepresentation(rep) {
      representations.push(rep)
    },
    setTemplateImage(flag) {
      templateImage = Boolean(flag)
    },
  }
}

test("tintMonochromeBgra keeps alpha and maps dark/light monochrome channels", () => {
  // 2 像素 BGRA: 像素 0 全透明，像素 1 半透明黑色 (0, 0, 0, 180)
  const src = Buffer.from([12, 34, 56, 0, 0, 0, 0, 180])

  const white = tintMonochromeBgra(src, true)
  assert.deepEqual([...white], [0, 0, 0, 0, 180, 180, 180, 180])

  const black = tintMonochromeBgra(src, false)
  assert.deepEqual([...black], [0, 0, 0, 0, 0, 0, 0, 180])
})

test("padBgraToSquare centers non-square bitmaps without distortion", () => {
  // 4x2 位图，每个像素 4 字节，全填 255
  const src = Buffer.alloc(4 * 2 * 4, 255)
  const { buffer, size } = padBgraToSquare(src, 4, 2)

  assert.equal(size, 4)
  assert.equal(buffer.length, 4 * 4 * 4)
  // 第 0 行和第 3 行应为透明（全 0）
  assert.equal(
    buffer.subarray(0, 16).every((b) => b === 0),
    true
  )
  assert.equal(
    buffer.subarray(48, 64).every((b) => b === 0),
    true
  )
  // 第 1 行和第 2 行应为原数据（全 255）
  assert.equal(
    buffer.subarray(16, 48).every((b) => b === 255),
    true
  )

  // 正方形直接原样返回
  const sq = Buffer.alloc(2 * 2 * 4, 7)
  const res = padBgraToSquare(sq, 2, 2)
  assert.equal(res.size, 2)
  assert.equal(res.buffer, sq)
})

test("createTrayIcon builds 1x+2x template image on macOS", () => {
  const rawTemplate = createFakeImage({
    width: 52,
    height: 44,
    bitmap: Buffer.alloc(52 * 44 * 4),
  })
  const nativeImage = {
    createFromPath(p) {
      assert.equal(p, `/icons/${TRAY_TEMPLATE_ICON_NAME}`)
      return rawTemplate
    },
    createEmpty() {
      return createFakeImage({ width: 0, height: 0, empty: false })
    },
    createFromDataURL() {
      throw new Error("should not fall back to data URL")
    },
  }

  const icon = createTrayIcon({
    platform: "darwin",
    shouldUseDarkColors: true,
    resolveIconPath: (names) =>
      names.includes(TRAY_TEMPLATE_ICON_NAME)
        ? `/icons/${TRAY_TEMPLATE_ICON_NAME}`
        : null,
    nativeImage,
    fallbackDataUrl: "data:image/png;base64,xxx",
  })

  assert.equal(icon.isTemplateImage, true)
  assert.equal(icon.representations.length, 2)
  assert.equal(icon.representations[0].scaleFactor, 1.0)
  assert.equal(icon.representations[0].width, 21)
  assert.equal(icon.representations[0].height, 18)
  assert.equal(icon.representations[1].scaleFactor, 2.0)
  assert.equal(icon.representations[1].width, 42)
  assert.equal(icon.representations[1].height, 36)
})

test("createTrayIcon builds white/black square monochrome bitmap on Linux and Windows", () => {
  // 4x2 单色模板图，像素 alpha=200
  const srcBitmap = Buffer.alloc(4 * 2 * 4)
  for (let i = 3; i < srcBitmap.length; i += 4) srcBitmap[i] = 200
  const rawTemplate = createFakeImage({
    width: 4,
    height: 2,
    bitmap: srcBitmap,
  })

  let captured = null
  const nativeImage = {
    createFromPath() {
      return rawTemplate
    },
    createFromBitmap(buffer, opts) {
      captured = { buffer, opts }
      return createFakeImage({
        width: opts.width,
        height: opts.height,
        bitmap: buffer,
      })
    },
    createFromDataURL() {
      throw new Error("should not fall back to data URL")
    },
  }

  // Linux 深色模式 -> 纯白前景 (200,200,200,200)，居中补为 4x4
  const darkIcon = createTrayIcon({
    platform: "linux",
    shouldUseDarkColors: true,
    resolveIconPath: () => `/icons/${TRAY_TEMPLATE_ICON_NAME}`,
    nativeImage,
    fallbackDataUrl: "data:image/png;base64,xxx",
  })
  assert.equal(darkIcon.isTemplateImage, false)
  assert.deepEqual(captured.opts, { width: 4, height: 4 })
  // 第 1 行第 0 个像素（偏移 16）应为白色 premultiplied (200,200,200,200)
  assert.deepEqual([...captured.buffer.subarray(16, 20)], [200, 200, 200, 200])

  // Windows 浅色模式 -> 纯黑前景 (0,0,0,200)，居中补为 4x4
  const lightIcon = createTrayIcon({
    platform: "win32",
    shouldUseDarkColors: false,
    resolveIconPath: () => `/icons/${TRAY_TEMPLATE_ICON_NAME}`,
    nativeImage,
    fallbackDataUrl: "data:image/png;base64,xxx",
  })
  assert.equal(lightIcon.isTemplateImage, false)
  assert.deepEqual([...captured.buffer.subarray(16, 20)], [0, 0, 0, 200])
})

test("createTrayIcon falls back to app icon and transparent placeholder when template is missing", () => {
  let fallbackUsed = false
  const nativeImage = {
    createFromPath(p) {
      if (p === "/icons/32x32.png") {
        return createFakeImage({
          width: 32,
          height: 32,
          bitmap: Buffer.alloc(32 * 32 * 4),
        })
      }
      return createFakeImage({ width: 0, height: 0, empty: true })
    },
    createFromDataURL(url) {
      fallbackUsed = true
      return { url, isEmpty: () => false }
    },
  }

  const icon1 = createTrayIcon({
    platform: "linux",
    shouldUseDarkColors: false,
    resolveIconPath: (names) =>
      names.includes("32x32.png") ? "/icons/32x32.png" : null,
    nativeImage,
    fallbackDataUrl: "data:image/png;base64,empty",
  })
  assert.deepEqual(icon1.getSize(), { width: 18, height: 18 })
  assert.equal(fallbackUsed, false)

  const icon2 = createTrayIcon({
    platform: "linux",
    shouldUseDarkColors: false,
    resolveIconPath: () => null,
    nativeImage,
    fallbackDataUrl: "data:image/png;base64,empty",
  })
  assert.equal(fallbackUsed, true)
  assert.equal(icon2.url, "data:image/png;base64,empty")
})
