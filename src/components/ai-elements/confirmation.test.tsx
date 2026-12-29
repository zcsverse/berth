import { cleanup, render, screen } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import { Confirmation } from "./confirmation"

describe("Confirmation", () => {
  afterEach(() => {
    cleanup()
  })

  it("renders tool name, command summary, and invokes onSelect with chosen option or null on reject", async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <Confirmation
          toolName="bash"
          input={{ command: "cargo test -p berth-group" }}
          options={[
            { id: "allow_once", name: "Allow once", kind: "allow_once" },
            { id: "allow_always", name: "Always allow", kind: "allow_always" },
          ]}
          onSelect={onSelect}
        />
      </NextIntlClientProvider>
    )

    expect(screen.getByText("bash")).toBeVisible()
    expect(screen.getByText("cargo test -p berth-group")).toBeVisible()

    await user.click(screen.getByRole("button", { name: "Allow once" }))
    expect(onSelect).toHaveBeenCalledWith("allow_once")

    await user.click(screen.getByRole("button", { name: "Reject" }))
    expect(onSelect).toHaveBeenCalledWith(null)
  })

  it("unwraps a tool input packed in a message and names the options its own way", () => {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <Confirmation
          toolName="Allow bash?"
          input={{ method: "confirm", message: '{"command":"ls -la"}' }}
          options={[
            { id: "yes", name: "Yes", kind: "allow_once" },
            { id: "no", name: "No", kind: "reject_once" },
          ]}
          onSelect={vi.fn()}
        />
      </NextIntlClientProvider>
    )
    expect(screen.getByText("ls -la")).toBeVisible()
    expect(
      screen.getAllByRole("button").map((item) => item.textContent)
    ).toEqual(["Allow once", "Reject"])
  })

  it("keeps the names when several options are of the same kind", () => {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <Confirmation
          toolName="Pick"
          options={[
            { id: "0", name: "main", kind: "allow_once" },
            { id: "1", name: "dev", kind: "allow_once" },
          ]}
          onSelect={vi.fn()}
        />
      </NextIntlClientProvider>
    )
    expect(screen.getByRole("button", { name: "main" })).toBeVisible()
    expect(screen.getByRole("button", { name: "dev" })).toBeVisible()
  })
})
