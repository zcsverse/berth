import { cleanup, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"

vi.mock(
  "@/components/project-management/berth-tasks/berth-tasks-console",
  () => ({
    BerthTasksConsole: () => <div>unified-todo-console</div>,
  })
)

import { BerthTasksPage } from "./berth-tasks"

describe("BerthTasksPage", () => {
  afterEach(() => {
    cleanup()
  })

  it("renders the unified todo console regardless of active project", () => {
    render(<BerthTasksPage visible active />)
    expect(screen.getByText("unified-todo-console")).toBeTruthy()
  })

  it("renders the unified todo console when a project is active", () => {
    render(
      <BerthTasksPage
        folderId={7}
        folderPath="/repo"
        visible
        active
        selectedAgent="claude_code"
        onSelectAgent={vi.fn()}
      />
    )
    expect(screen.getByText("unified-todo-console")).toBeTruthy()
  })
})
