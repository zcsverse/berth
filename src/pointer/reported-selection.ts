import { create } from "zustand"

import type { PointerSelection, SourceRef } from "./types"

/**
 * 各查看器上报的当前选区（唯一权威）。PointerProvider 经 `reportedSelectionRef`
 * 读写；工作区同步订阅 `lastSource`，把用户正指着的内容交给终端 Agent。
 */
export const useReportedSelection = create<{
  selection: PointerSelection | null
  /**
   * 最近一次有出处的选区。预览层在 DOM 选区离开容器时报空，焦点移进终端去提问
   * 不算取消选择，所以此时保留；在其他地方报空（阅读区里取消选择、换文档）才清空。
   */
  lastSource: SourceRef | null
}>()(() => ({ selection: null, lastSource: null }))

function focusInTerminal(): boolean {
  return Boolean(
    typeof document !== "undefined" &&
    document.activeElement?.closest("[data-terminal-surface]")
  )
}

/** 给 provider 保留 ref 形状的读写入口，底层就是上面的 store。 */
export const reportedSelectionRef = {
  get current(): PointerSelection | null {
    return useReportedSelection.getState().selection
  },
  set current(selection: PointerSelection | null) {
    const state = useReportedSelection.getState()
    if (state.selection === selection) return
    const source = selection?.excerpt.trim() ? selection.source : null
    useReportedSelection.setState({
      selection,
      lastSource: source ?? (focusInTerminal() ? state.lastSource : null),
    })
  },
}
