import { screen } from "electron"

/** Read the target display work area for `sourceBounds` (or primary display), returning null if unavailable. */
export function resolveDisplayWorkAreaForBounds(
  sourceBounds: Electron.Rectangle | null
): Electron.Rectangle | null {
  try {
    const display = sourceBounds
      ? screen.getDisplayMatching(sourceBounds)
      : screen.getPrimaryDisplay()
    const wa = display?.workArea
    if (
      wa &&
      Number.isFinite(wa.x) &&
      Number.isFinite(wa.y) &&
      Number.isFinite(wa.width) &&
      Number.isFinite(wa.height) &&
      wa.width > 0 &&
      wa.height > 0
    ) {
      return { x: wa.x, y: wa.y, width: wa.width, height: wa.height }
    }
  } catch {
    // Screen queries can throw before app ready or in headless test harnesses.
  }
  return null
}
