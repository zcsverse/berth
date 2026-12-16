import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { StepGroup } from "./step-group"

describe("StepGroup", () => {
  afterEach(() => {
    cleanup()
  })

  it("collapses completed steps by default and expands to show details and clickable files", async () => {
    const user = userEvent.setup()
    const onOpenFile = vi.fn()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <StepGroup
          steps={[
            { text: "Inspecting workspace", thinking: true },
            { text: "read_file src/app.tsx" },
          ]}
          files={[
            { path: "src/app.tsx", status: "modified", added: 10, removed: 2 },
          ]}
          onOpenFile={onOpenFile}
        />
      </NextIntlClientProvider>
    )

    const toggle = screen.getByRole("button", { expanded: false })
    expect(toggle).toHaveTextContent("2 steps")
    expect(screen.queryByText("Inspecting workspace")).toBeNull()

    await user.click(toggle)
    expect(screen.getByText("Inspecting workspace")).toBeVisible()
    expect(screen.getByText("read_file src/app.tsx")).toBeVisible()

    await user.click(screen.getByRole("button", { name: "src/app.tsx" }))
    expect(onOpenFile).toHaveBeenCalledWith("src/app.tsx")
  })

  it("shows live latest step while running", () => {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <StepGroup steps={[{ text: "Running cargo check" }]} running />
      </NextIntlClientProvider>
    )
    expect(screen.getByText("Running cargo check")).toBeVisible()
  })
})
