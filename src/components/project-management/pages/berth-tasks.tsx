"use client"

import { BerthTasksConsole } from "@/components/project-management/berth-tasks/berth-tasks-console"

export function BerthTasksPage({
  visible,
  active,
}: {
  visible: boolean
  active: boolean
}) {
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
