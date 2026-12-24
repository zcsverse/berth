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

  it("renders the unified todo console", () => {
    render(<BerthTasksPage visible active />)
    expect(screen.getByText("unified-todo-console")).toBeTruthy()
  })
})
