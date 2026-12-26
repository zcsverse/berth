import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { Pin, Plus, RefreshCw, Search, Users } from "lucide-react"
import { NextIntlClientProvider } from "next-intl"
import type { ReactNode } from "react"
import { describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import {
  SidebarHeader,
  SidebarHeaderActions,
  SidebarHeaderButton,
  SidebarHeaderTabs,
} from "@/components/layout/sidebar/sidebar-header"

const wrap = (children: ReactNode) => (
  <NextIntlClientProvider locale="en" messages={en}>
    {children}
  </NextIntlClientProvider>
)

describe("SidebarHeader", () => {
  it("标题只给读屏；标签只显示图标，名称在提示与无障碍名称里", () => {
    const onChange = vi.fn()
    const { rerender } = render(wrap(<SidebarHeader title="Tasks" />))
    expect(screen.getByRole("heading", { name: "Tasks" }).className).toBe(
      "sr-only"
    )

    rerender(
      wrap(
        <>
          <SidebarHeader title="Tasks" />
          <SidebarHeaderTabs
            value="a"
            onChange={onChange}
            tabs={[
              { id: "a", label: "Alpha", icon: Users },
              { id: "b", label: "Beta", icon: "data:image/svg+xml;base64,AA" },
            ]}
          />
        </>
      )
    )
    expect(screen.queryByRole("heading")).toBeNull()
    const alpha = screen.getByRole("tab", { name: "Alpha" })
    expect(alpha.ariaSelected).toBe("true")
    expect(alpha.title).toBe("Alpha")
    expect(alpha.textContent).toBe("")
    fireEvent.click(screen.getByRole("tab", { name: "Beta" }))
    expect(onChange).toHaveBeenCalledWith("b")

    rerender(wrap(<SidebarHeader title="Tasks" />))
    expect(screen.getByRole("heading", { name: "Tasks" })).toBeTruthy()
  })

  it("左上角没有窗口按钮时操作靠左；有标签或 macOS 按钮时仍靠右", () => {
    const slot = (node: ReactNode) => {
      const { container, unmount } = render(wrap(node))
      const last = [
        ...container.querySelectorAll("[data-berth-drag-region]"),
      ].some((el) => el.classList.contains("order-last"))
      unmount()
      return last
    }
    expect(slot(<SidebarHeader title="Projects" reserve={0} />)).toBe(true)
    expect(slot(<SidebarHeader title="Projects" reserve={28} />)).toBe(false)
    expect(
      slot(
        <>
          <SidebarHeader title="Projects" reserve={0} />
          <SidebarHeaderTabs
            value="a"
            onChange={() => {}}
            tabs={[{ id: "a", label: "Alpha", icon: Users }]}
          />
        </>
      )
    ).toBe(false)
  })

  it("有标签没给图标时整组显示文字", () => {
    render(
      wrap(
        <>
          <SidebarHeader title="Plugin" />
          <SidebarHeaderTabs
            value="a"
            onChange={() => {}}
            tabs={[
              { id: "a", label: "Alpha", icon: Users },
              { id: "b", label: "Beta" },
            ]}
          />
        </>
      )
    )
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual([
      "Alpha",
      "Beta",
    ])
  })

  it("操作最多直接显示 3 个，几处来源合起来算，其余在「更多」里仍能点到", async () => {
    const user = userEvent.setup()
    const refresh = vi.fn()
    const view = (withPanel: boolean) =>
      wrap(
        <>
          <SidebarHeader title="Projects" />
          <SidebarHeaderActions>
            <SidebarHeaderButton icon={Pin} label="Pin" onClick={() => {}} />
            <SidebarHeaderButton
              icon={Search}
              label="Find"
              onClick={() => {}}
            />
            <SidebarHeaderButton icon={Plus} label="New" onClick={() => {}} />
          </SidebarHeaderActions>
          {withPanel ? (
            <SidebarHeaderActions>
              <SidebarHeaderButton
                icon={RefreshCw}
                label="Refresh"
                onClick={refresh}
              />
            </SidebarHeaderActions>
          ) : null}
        </>
      )
    const { rerender } = render(view(false))
    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull()

    rerender(view(true))
    expect(
      screen.getAllByRole("button").map((button) => button.ariaLabel)
    ).toEqual(["Pin", "Find", "New", "More actions"])
    await user.click(screen.getByRole("button", { name: "More actions" }))
    await user.click(await screen.findByRole("menuitem", { name: "Refresh" }))
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))

    rerender(view(false))
    expect(screen.queryByRole("button", { name: "More actions" })).toBeNull()
  })

  it("带菜单的操作点开是菜单；被收进「更多」时菜单项直接列在里面", async () => {
    const user = userEvent.setup()
    const addDevice = vi.fn()
    const menu = [{ id: "device", icon: Plus, label: "Device", run: addDevice }]
    const view = (before: string[]) =>
      wrap(
        <>
          <SidebarHeader title="Projects" />
          <SidebarHeaderActions>
            {before.map((label) => (
              <SidebarHeaderButton
                key={label}
                icon={Pin}
                label={label}
                onClick={() => {}}
              />
            ))}
            <SidebarHeaderButton icon={Plus} label="Add" menu={menu} />
          </SidebarHeaderActions>
        </>
      )
    const { unmount } = render(view([]))
    await user.click(screen.getByRole("button", { name: "Add" }))
    await user.click(await screen.findByRole("menuitem", { name: "Device" }))
    await waitFor(() => expect(addDevice).toHaveBeenCalledTimes(1))
    unmount()

    render(view(["A", "B", "C"]))
    await user.click(screen.getByRole("button", { name: "More actions" }))
    await user.click(await screen.findByRole("menuitem", { name: "Device" }))
    await waitFor(() => expect(addDevice).toHaveBeenCalledTimes(2))
  })
})
