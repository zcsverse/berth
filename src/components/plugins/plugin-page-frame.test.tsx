import { StrictMode } from "react"
import { render } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import type { PageHost } from "@/lib/plugins/plugin-page"

const connections: { send: ReturnType<typeof vi.fn>; disposed: boolean }[] = []

vi.mock("next-intl", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next-intl")>()),
  useTranslations: () => (key: string) => key,
}))
vi.mock("@/lib/plugins/plugin-page", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/plugins/plugin-page")>()),
  connectPluginPage: () => {
    const connection = { send: vi.fn(), disposed: false }
    connections.push(connection)
    return {
      send: connection.send,
      update: vi.fn(),
      request: vi.fn(),
      dispose: () => {
        connection.disposed = true
      },
    }
  },
}))

const { PluginPageFrame } = await import("./plugin-page-frame")

const host = (content: string): PageHost => ({
  plugin: "latex",
  permissions: [],
  root: "/repo",
  project: null,
  locale: "en",
  context: {
    kind: "editor",
    id: "tex",
    mode: "edit",
    path: "main.tex",
    readOnly: false,
    content,
  },
})

describe("PluginPageFrame", () => {
  it("pushes the loaded file to the live connection when the handshake snapshot was empty", () => {
    connections.length = 0
    // 握手快照是加载前的空内容；开发模式下 effect 重挂会丢掉第一条连接里排着的推送
    render(
      <StrictMode>
        <PluginPageFrame
          page="page/index.html"
          host={host("")}
          externalContent={"\\documentclass{article}"}
          title="main.tex"
        />
      </StrictMode>
    )
    const live = connections.filter((connection) => !connection.disposed)
    expect(live).toHaveLength(1)
    expect(live[0].send).toHaveBeenCalledWith("editor.externalChange", {
      content: "\\documentclass{article}",
    })
  })

  it("does not echo content the page already has", () => {
    connections.length = 0
    render(
      <PluginPageFrame
        page="page/index.html"
        host={host("same")}
        externalContent="same"
        title="main.tex"
      />
    )
    expect(connections[0].send).not.toHaveBeenCalledWith(
      "editor.externalChange",
      expect.anything()
    )
  })
})
