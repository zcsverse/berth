"use client"

import { BerthTasksConsole } from "@/components/project-management/berth-tasks/berth-tasks-console"
import type { ProjectPageProps } from "./types"

export function BerthTasksPage({
  visible,
  active,
}: Pick<ProjectPageProps, "visible" | "active"> & Partial<ProjectPageProps>) {
  return (
    <div className="flex h-full min-h-0 flex-col">
      <BerthTasksConsole
        className="h-full min-h-0"
        surfaceActive={visible && active}
      />
    </div>
  )
}
export default BerthTasksPage
