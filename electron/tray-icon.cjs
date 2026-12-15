"use strict"

const TRAY_TEMPLATE_ICON_NAME = "tray-icon-template.png"
const FALLBACK_TRAY_ICON_NAMES = ["32x32.png", "icon.png"]
const MACOS_TRAY_LOGICAL_HEIGHT = 18

/**
 * 将 Electron nativeImage.toBitmap() 产出的 premultiplied BGRA 像素缓冲
 * 统一着色为纯白或纯黑单色，同时保留原始 alpha 抗锯齿通道。
 *
 * 在 premultiplied alpha 下：
 * - 纯白像素 (255, 255, 255, a) -> (a, a, a, a)
 * - 纯黑像素 (0, 0, 0, a)       -> (0, 0, 0, a)
 */
function tintMonochromeBgra(bitmap, useWhite) {
  const out = Buffer.allocUnsafe(bitmap.length)
  for (let i = 0; i + 3 < bitmap.length; i += 4) {
    const alpha = bitmap[i + 3]
    const channel = useWhite ? alpha : 0
    out[i] = channel
    out[i + 1] = channel
    out[i + 2] = channel
    out[i + 3] = alpha
  }
  return out
}

/**
 * 将非正方形 BGRA 位图居中补透明边为正方形，避免部分 Linux/Windows 托盘宿主按 1:1 拉伸变形。
 */
function padBgraToSquare(bitmap, width, height) {
  if (width === height) {
    return { buffer: bitmap, size: width }
  }
  const size = Math.max(width, height)
  const out = Buffer.alloc(size * size * 4)
  const offsetX = Math.floor((size - width) / 2)
  const offsetY = Math.floor((size - height) / 2)
  const srcRowBytes = width * 4
  const dstRowBytes = size * 4
  for (let y = 0; y < height; y += 1) {
    const srcStart = y * srcRowBytes
    const dstStart = (y + offsetY) * dstRowBytes + offsetX * 4
    bitmap.copy(out, dstStart, srcStart, srcStart + srcRowBytes)
  }
  return { buffer: out, size }
}

/**
 * 构建 macOS 菜单栏 Template Image：
 * 保留原始纵横比，同时注入 1x 与 2x representation 以保证 Retina 屏清晰度，
 * 并标记 setTemplateImage(true) 由系统自动适配浅色/深色/高亮状态栏。
 */
function buildMacosTemplateTrayIcon(rawImg, nativeImage) {
  const { width, height } = rawImg.getSize()
  if (!width || !height) return null

  const logicalHeight = MACOS_TRAY_LOGICAL_HEIGHT
  const logicalWidth = Math.max(1, Math.round((width / height) * logicalHeight))

  let icon = null
  if (
    typeof nativeImage.createEmpty === "function" &&
    typeof rawImg.toPNG === "function"
  ) {
    const img1x = rawImg.resize({
      width: logicalWidth,
      height: logicalHeight,
      quality: "best",
    })
    const img2x = rawImg.resize({
      width: logicalWidth * 2,
      height: logicalHeight * 2,
      quality: "best",
    })
    const composed = nativeImage.createEmpty()
    if (typeof composed.addRepresentation === "function") {
      composed.addRepresentation({
        scaleFactor: 1.0,
        width: logicalWidth,
        height: logicalHeight,
        buffer: img1x.toPNG(),
      })
      composed.addRepresentation({
        scaleFactor: 2.0,
        width: logicalWidth * 2,
        height: logicalHeight * 2,
        buffer: img2x.toPNG(),
      })
      icon = composed
    }
  }

  if (!icon) {
    icon = rawImg.resize({
      width: logicalWidth,
      height: logicalHeight,
      quality: "best",
    })
  }

  if (typeof icon.setTemplateImage === "function") {
    icon.setTemplateImage(true)
  }
  return icon
}

/**
 * 构建 Linux / Windows 单色状态栏图标：
 * 深色主题用纯白前景、浅色主题用纯黑前景，并居中补足为正方形防止托盘宿主拉伸。
 */
function buildDesktopMonochromeTrayIcon(
  rawImg,
  nativeImage,
  shouldUseDarkColors
) {
  const { width, height } = rawImg.getSize()
  if (!width || !height) return null

  if (
    typeof rawImg.toBitmap === "function" &&
    typeof nativeImage.createFromBitmap === "function"
  ) {
    const tinted = tintMonochromeBgra(
      rawImg.toBitmap(),
      Boolean(shouldUseDarkColors)
    )
    const { buffer, size } = padBgraToSquare(tinted, width, height)
    const icon = nativeImage.createFromBitmap(buffer, {
      width: size,
      height: size,
    })
    if (icon && !icon.isEmpty()) {
      return icon
    }
  }

  return rawImg.resize({ width: 18, height: 18 })
}

/**
 * 按当前平台与深浅色主题构建单色状态栏图标；
 * 若模板图标缺失或无法加载，回退到常规应用图标，最终兜底为透明占位图。
 */
function createTrayIcon({
  platform = process.platform,
  shouldUseDarkColors = false,
  resolveIconPath,
  nativeImage,
  fallbackDataUrl,
}) {
  const templatePath = resolveIconPath([TRAY_TEMPLATE_ICON_NAME])
  if (templatePath) {
    const rawImg = nativeImage.createFromPath(templatePath)
    if (rawImg && !rawImg.isEmpty()) {
      const icon =
        platform === "darwin"
          ? buildMacosTemplateTrayIcon(rawImg, nativeImage)
          : buildDesktopMonochromeTrayIcon(
              rawImg,
              nativeImage,
              shouldUseDarkColors
            )
      if (icon && !icon.isEmpty()) {
        return icon
      }
    }
  }

  const fallbackPath = resolveIconPath(FALLBACK_TRAY_ICON_NAMES)
  if (fallbackPath) {
    const img = nativeImage.createFromPath(fallbackPath)
    if (img && !img.isEmpty()) {
      return img.resize({ width: 18, height: 18 })
    }
  }

  return nativeImage.createFromDataURL(fallbackDataUrl)
}

module.exports = {
  TRAY_TEMPLATE_ICON_NAME,
  FALLBACK_TRAY_ICON_NAMES,
  MACOS_TRAY_LOGICAL_HEIGHT,
  tintMonochromeBgra,
  padBgraToSquare,
  createTrayIcon,
}
