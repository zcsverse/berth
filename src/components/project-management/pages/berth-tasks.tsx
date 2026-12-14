"use client"

import { BerthTasksConsole } from "@/components/project-management/berth-tasks/berth-tasks-console"
import { TodayList } from "@/components/project-management/berth-tasks/today-list"
import type { ProjectPageProps } from "./types"

export function BerthTasksPage({
  folderId,
  selectedAgent,
  visible,
  active,
}: Pick<ProjectPageProps, "visible" | "active"> & Partial<ProjectPageProps>) {
  if (folderId == null) {
    return (
      <div className="h-full overflow-auto px-2 py-3">
        <TodayList active={visible && active} />
      </div>
    )
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <BerthTasksConsole
        folderId={folderId}
        selectedAgent={selectedAgent}
        className="h-full min-h-0"
        surfaceActive={visible && active}
      />
    </div>
  )
}
export default BerthTasksPage
