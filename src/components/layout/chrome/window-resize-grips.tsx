"use client"

import { useEffect, useState, type CSSProperties } from "react"
import { getElectronBridge } from "@/lib/desktop"
import { getCurrentWindow, isLocalDesktop } from "@/lib/platform"
import { usePlatform } from "@/hooks/use-platform"
import { WINDOW_CONTROLS_WIDTH } from "@/components/layout/chrome/window-controls"

/**
 * Linux 无边框窗口的隐形边缘/角缩放热区。
 *
 * macOS（titleBarStyle: "hiddenInset"）与 Windows 均原生支持无边框边缘缩放，
 * 因此绝不在 macOS/Windows 上渲染透明热区，避免多余透明遮罩拦截边缘点击。
 * 仅在 Linux 无边框桌面窗口且非最大化、可缩放时挂载。
 */

type ResizeDir =
  | "North"
  | "South"
  | "East"
  | "West"
  | "NorthWest"
  | "SouthWest"
  | "SouthEast"

/** Edge strip thickness — matches the feel of native invisible resize borders. */
const EDGE = 4
/** Corner hit-zone size. */
const CORNER = 14
/**
 * Height of the window-controls strip — always h-8 (2rem), even when the title
 * bar itself is h-11 at narrow widths. The right edge starts below it. Uses rem
 * (not a fixed 32px) so it tracks the app zoom level (root font-size, set by
 * appearance-script); a px value would let the grip overlap the close button at
 * zoom levels above 100%.
 */
const CONTROLS_HEIGHT = "2rem"

async function beginResize(dir: ResizeDir) {
  try {
    const win = await getCurrentWindow()
    await win?.startResizeDragging(dir)
  } catch (err) {
    console.error("[WindowResizeGrips] startResizeDragging failed:", err)
  }
}

const GRIPS: { dir: ResizeDir; cursor: string; style: CSSProperties }[] = [
  // Edges. The top edge stops before the controls strip so the close button
  // stays fully clickable; the right edge starts below the controls bar.
  {
    dir: "North",
    cursor: "ns-resize",
    style: { top: 0, left: 0, right: WINDOW_CONTROLS_WIDTH, height: EDGE },
  },
  {
    dir: "South",
    cursor: "ns-resize",
    style: { bottom: 0, left: 0, right: 0, height: EDGE },
  },
  {
    dir: "West",
    cursor: "ew-resize",
    style: { top: 0, bottom: 0, left: 0, width: EDGE },
  },
  {
    dir: "East",
    cursor: "ew-resize",
    style: { top: CONTROLS_HEIGHT, bottom: 0, right: 0, width: EDGE },
  },
  // Corners (NorthEast is omitted — the window controls occupy that corner).
  {
    dir: "NorthWest",
    cursor: "nwse-resize",
    style: { top: 0, left: 0, width: CORNER, height: CORNER },
  },
  {
    dir: "SouthWest",
    cursor: "nesw-resize",
    style: { bottom: 0, left: 0, width: CORNER, height: CORNER },
  },
  {
    dir: "SouthEast",
    cursor: "nwse-resize",
    style: { bottom: 0, right: 0, width: CORNER, height: CORNER },
  },
]

export function WindowResizeGrips() {
  const { isLinux } = usePlatform()
  const [enabled, setEnabled] = useState(false)

  // Electron preload 暴露权威的 process.platform（darwin / win32 / linux），
  // 优先于 navigator UA 判定，确保 macOS 与 Windows 首帧起绝不渲染热区遮罩。
  const electronPlatform = getElectronBridge()?.platform
  const isLinuxDesktop =
    isLocalDesktop() &&
    (electronPlatform ? electronPlatform === "linux" : isLinux)

  useEffect(() => {
    if (!isLinuxDesktop) {
      return
    }

    let disposed = false
    let unlisten: (() => void) | null = null

    void getCurrentWindow().then(async (win) => {
      if (disposed || !win) return

      // 不可缩放窗口不挂载缩放热区。
      let resizable = true
      try {
        resizable = await win.isResizable()
      } catch {
        resizable = true
      }
      if (disposed || !resizable) {
        setEnabled(false)
        return
      }

      const sync = async () => {
        try {
          const maximized = await win.isMaximized()
          if (!disposed) setEnabled(!maximized)
        } catch {
          if (!disposed) setEnabled(true)
        }
      }

      await sync()
      win
        .onResized(() => void sync())
        .then((u) => {
          if (disposed) u()
          else unlisten = u
        })
        .catch(() => {
          unlisten = null
        })
    })

    return () => {
      disposed = true
      unlisten?.()
    }
  }, [isLinuxDesktop])

  if (!isLinuxDesktop || !enabled) return null

  return (
    <div aria-hidden className="pointer-events-none fixed inset-0 z-[100]">
      {GRIPS.map((grip) => (
        <div
          key={grip.dir}
          className="pointer-events-auto absolute"
          style={{ ...grip.style, cursor: grip.cursor }}
          onMouseDown={(e) => {
            if (e.button !== 0) return
            e.preventDefault()
            void beginResize(grip.dir)
          }}
        />
      ))}
    </div>
  )
}
