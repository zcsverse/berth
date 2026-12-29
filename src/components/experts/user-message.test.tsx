import { cleanup, render, screen } from "@testing-library/react"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"
import { UserMessage } from "./user-message"

vi.mock("@/components/ai-elements/link-safety", () => ({
  useStreamdownLinkSafety: () => ({ renderModal: () => null }),
}))

afterEach(cleanup)

const show = (text: string) =>
  render(
    <NextIntlClientProvider locale="en" messages={en}>
      <UserMessage text={text} />
    </NextIntlClientProvider>
  ).container

it("links files and addresses, and leaves the rest as typed", () => {
  const text =
    "# 看看 /p/a/x.pdf#page=8，\n  <b>*不变*</b> Node.js and/or 见 https://a.com/b。`src/a.ts:12` `npm run dev`"
  const container = show(text)
  const files = screen.getAllByRole("button")
  expect(files.map((file) => file.title)).toEqual([
    "/p/a/x.pdf#page=8",
    "./src/a.ts#L12",
  ])
  expect(screen.getByRole("link")).toHaveAttribute("href", "https://a.com/b")
  expect(container.querySelector("code")).toHaveTextContent("npm run dev")
  expect(container).toHaveTextContent("<b>*不变*</b> Node.js and/or 见")
  expect(container.querySelector(".whitespace-pre-wrap")).not.toBeNull()
})

it("keeps a code block together", () => {
  const container = show("改一下\n```ts\nconst a = `x`\n  b()\n```\n谢谢")
  expect(container.querySelector("pre")?.textContent).toBe(
    "const a = `x`\n  b()"
  )
  // 代码块自己占一行，后面那个换行不再空出一行
  expect(container.querySelector("pre")?.nextSibling?.textContent).toBe("谢谢")
})
