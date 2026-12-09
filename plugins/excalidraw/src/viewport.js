/**
 * 画板视口状态（缩放比例与画布偏移）的提取、合并与 LRU 缓存管理。
 * Excalidraw 的 `serializeAsJSON` 不持久化 zoom / scrollX / scrollY，
 * 因此按画板路径存进 `berth.storage`（`editor-viewports`），切 Tab、外部改写重载或重开文件时恢复。
 */

export const VIEWPORT_STORAGE_KEY = "editor-viewports"
export const MAX_SAVED_VIEWPORTS = 64

/** 从 Excalidraw `appState` 或存储记录中提取合法的视口状态。 */
export function normalizeViewport(source) {
  if (!source || typeof source !== "object") return null
  const rawZoom =
    typeof source.zoom === "number" ? source.zoom : source.zoom?.value
  const { scrollX, scrollY } = source
  if (
    !Number.isFinite(rawZoom) ||
    rawZoom <= 0 ||
    !Number.isFinite(scrollX) ||
    !Number.isFinite(scrollY)
  ) {
    return null
  }
  return { zoom: rawZoom, scrollX, scrollY }
}

/** 判断两个视口状态是否在浮点容差内一致，避免无意义的重复写入。 */
export function sameViewport(a, b) {
  if (!a || !b) return a === b
  return (
    Math.abs(a.zoom - b.zoom) <= 1e-4 &&
    Math.abs(a.scrollX - b.scrollX) <= 0.5 &&
    Math.abs(a.scrollY - b.scrollY) <= 0.5
  )
}

/** 将已保存的视口合并进 Excalidraw `initialData`，不修改原 `scene` 对象。 */
export function applySavedViewport(scene, viewport) {
  const normalized = normalizeViewport(viewport)
  if (!normalized) return scene
  const nextAppState = {
    ...(scene?.appState ?? {}),
    zoom: { value: normalized.zoom },
    scrollX: normalized.scrollX,
    scrollY: normalized.scrollY,
  }
  if (!scene) return { appState: nextAppState }
  return {
    ...scene,
    appState: nextAppState,
  }
}

/** 更新视口 LRU 映射表，超过上限时淘汰最早条目。 */
export function updateViewportMap(stored, key, viewport) {
  const normalized = normalizeViewport(viewport)
  const base =
    stored && typeof stored === "object" && !Array.isArray(stored) ? stored : {}
  if (!key || !normalized) return { ...base }
  const next = {}
  const entries = Object.entries(base).filter(([entryKey]) => entryKey !== key)
  const trimmed =
    entries.length >= MAX_SAVED_VIEWPORTS
      ? entries.slice(entries.length - MAX_SAVED_VIEWPORTS + 1)
      : entries
  for (const [entryKey, value] of trimmed) {
    next[entryKey] = value
  }
  next[key] = normalized
  return next
}
