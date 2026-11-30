// 懒加载 Excalidraw 渲染器：用于空间图库缩略图与离线素材库图形预览，避免侧栏首屏同步加载大体积引擎。
import "./asset-path.js"
import { parseExcalidrawFile } from "./format.js"

let enginePromise = null
function loadEngine() {
  enginePromise ??= import("@excalidraw/excalidraw")
  return enginePromise
}

/**
 * 将 Excalidraw 场景文本或元素数组渲染为轻量 SVG data URL。
 * @param {{ path?: string, content?: string, elements?: any[], theme?: "light" | "dark" }} input
 */
export async function renderThumbnail({
  path = "preview.excalidraw",
  content,
  elements,
  theme = "light",
}) {
  const { exportToSvg, restore } = await loadEngine()
  let rawScene
  if (Array.isArray(elements)) {
    rawScene = { type: "excalidraw", elements }
  } else {
    const parsed = parseExcalidrawFile(path, String(content ?? ""))
    rawScene = parsed.scene
  }
  if (!rawScene?.elements?.length) return null
  const data = restore(rawScene, null, null)
  const visible = data.elements.filter((el) => !el.isDeleted)
  if (!visible.length) return null
  const svg = await exportToSvg({
    elements: visible,
    appState: {
      ...data.appState,
      exportBackground: false,
      exportWithDarkMode: theme === "dark",
    },
    files: data.files ?? {},
    exportPadding: 12,
  })
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg.outerHTML)}`
}
