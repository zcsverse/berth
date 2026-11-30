// 图库、素材库与改图共享一个侧栏入口；画板状态始终向当前编辑器取，不另存副本。
import { useEffect, useRef, useState } from "react"
import { createRoot } from "react-dom/client"
import { GalleryPanel } from "./gallery-panel.jsx"
import { MaterialsPanel } from "./materials-panel.jsx"
import { HistoryPanel } from "./history-panel.jsx"
import "./gallery/style.css"
import "./history-panel.css"

await berth.ready
const zh = berth.ui.locale.startsWith("zh")
const tabs = [
  { id: "gallery", label: zh ? "图库" : "Gallery" },
  { id: "library", label: zh ? "素材库" : "Materials" },
  { id: "revise", label: zh ? "改图" : "Revise" },
]

function Sidebar() {
  const [tab, setTab] = useState("gallery")
  const [target, setTarget] = useState(null)
  const [error, setError] = useState(null)
  const current = useRef(null)

  useEffect(() => {
    let cancelled = false
    let sequence = 0
    const refresh = async () => {
      const id = ++sequence
      try {
        const active = await berth.editor.active()
        if (cancelled || id !== sequence) return
        current.current = active?.path ?? null
        const state = active
          ? await berth.editor.request(active.path, "state")
          : null
        if (cancelled || id !== sequence) return
        setTarget(state ? { ...state, editorPath: active.path } : null)
        setError(null)
      } catch (e) {
        if (cancelled || id !== sequence) return
        current.current = null
        setTarget(null)
        setError(e.message)
      }
    }
    const off = berth.editor.onChange(refresh)
    void refresh()
    return () => {
      cancelled = true
      current.current = null
      off()
    }
  }, [])

  useEffect(() => {
    const off = berth.ui.onHeaderTab((next) => {
      if (tabs.some((item) => item.id === next)) setTab(next)
    })
    void berth.ui
      .setHeaderTabs(tabs, "gallery")
      .catch((e) => setError(e.message))
    return off
  }, [])

  const switchTab = (next) => {
    setTab(next)
    void berth.ui.setHeaderTabs(tabs, next).catch(() => {})
  }

  return (
    <>
      <div hidden={tab !== "gallery"}>
        <GalleryPanel editor={target} onGoRevise={() => switchTab("revise")} />
      </div>
      <div hidden={tab !== "library"}>
        <MaterialsPanel editor={target} />
      </div>
      <div hidden={tab !== "revise"}>
        {target ? (
          <HistoryPanel
            key={target.path ?? target.editorPath}
            {...target}
            isCurrent={() => current.current === target.editorPath}
          />
        ) : (
          <p className="berth-muted center">
            {zh
              ? "打开一张可编辑的 Excalidraw 画板，即可在这里改图与查看历史。"
              : "Open an editable Excalidraw drawing to revise and view history here."}
          </p>
        )}
      </div>
      {error ? (
        <p className="berth-error-text" role="alert">
          {error}
        </p>
      ) : null}
    </>
  )
}

createRoot(document.getElementById("root")).render(<Sidebar />)
