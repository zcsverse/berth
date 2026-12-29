import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import en from "@/i18n/messages/en.json"
import type { TodoWorkspaceTab } from "@/lib/files/file-workspace-tab"

const runtimeBridgeOperation = vi.fn()
const closeTodoTab = vi.fn()
const updateTodoTabTitle = vi.fn()
const useMarkdownLivePreview = vi.fn<(opts: unknown) => string[]>(() => [
  "mock-live-preview",
])
const openTerminalTab = vi.fn()
const getTerminalSession = vi.fn()

vi.mock("@/lib/runtime-bridge", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  runtimeBridgeOperation: (...args: unknown[]) =>
    runtimeBridgeOperation(...args),
}))

vi.mock("@/lib/api", () => ({
  getTerminalSession: (...args: unknown[]) => getTerminalSession(...args),
}))

vi.mock("@/stores/tab-store", () => ({
  useTabActions: () => ({ openTerminalTab }),
}))

vi.mock("@/stores/app-workspace-store", () => ({
  useAppWorkspaceStore: (
    selector: (s: {
      allFolders: Array<{
        id: number
        name: string
        path: string
        kind: string
      }>
    }) => unknown
  ) =>
    selector({
      allFolders: [
        {
          id: 1,
          name: "berth-dev",
          path: "/repo/berth-dev",
          kind: "regular",
        },
        {
          id: 2,
          name: "chat-hidden",
          path: "/tmp/chat",
          kind: "chat",
        },
      ],
    }),
}))

vi.mock("@/hooks/use-agent-profiles", () => ({
  useAgentProfiles: () => ({
    agents: [
      { id: "claude-code", name: "Claude" },
      { id: "codex", name: "Codex" },
    ],
  }),
  findAgentProfile: (
    agents: Array<{ id: string; name: string }>,
    id?: string | null
  ) => agents.find((a) => a.id === id) ?? null,
}))

vi.mock("@/components/experts/expert-runtime-store", () => {
  const reload = vi.fn().mockResolvedValue(undefined)
  const useGlobalExpertRuntimes = () => ({
    entries: [
      {
        id: "architect",
        name: "Architect",
        config: {
          agent: "claude-code",
          model: "claude-sonnet-4",
          defaultTarget: { kind: "globalDefault" },
        },
        source: "global",
        globalConfig: { agent: "claude-code" },
        localOverride: null,
      },
    ],
    loaded: true,
    reload,
  })
  return { useGlobalExpertRuntimes }
})

vi.mock("@/components/experts/expert-catalog", () => ({
  useExperts: () => ({
    catalog: {
      experts: [
        {
          id: "architect",
          expert: {
            name: "Architect",
            prompt: "",
            skills: [],
            mcp: [],
            plugins: [],
          },
          promptText: null,
          modified: null,
          error: null,
          issues: [],
        },
      ],
    },
  }),
}))

vi.mock("@/components/files/formats/text/use-markdown-live-preview", () => ({
  useMarkdownLivePreview: (opts: unknown) => useMarkdownLivePreview(opts),
}))

vi.mock("@/hooks/use-appearance", () => ({
  useZoomLevel: () => ({ zoomLevel: 100 }),
  useEditorFont: () => ({
    editorFontStack: "monospace",
    editorFontSize: 14,
    editorLigatures: false,
    editorVim: false,
  }),
}))

vi.mock("@/components/editor/code-editor", () => ({
  CodeEditor: ({
    documentId,
    value,
    capabilities,
    languageExtension,
    onChange,
  }: {
    documentId: string
    value: string
    capabilities?: { readOnly?: boolean }
    languageExtension?: unknown
    onChange?: (next: string) => void
  }) => (
    <textarea
      data-testid="todo-markdown-editor"
      data-document-id={documentId}
      data-has-live-preview={
        Array.isArray(languageExtension) && languageExtension.length > 0
          ? "true"
          : "false"
      }
      aria-label="Notes"
      readOnly={Boolean(capabilities?.readOnly)}
      value={value}
      onChange={(event) => onChange?.(event.target.value)}
    />
  ),
}))

vi.mock("./todo-workspace-tabs", () => ({
  closeTodoTab: (...args: unknown[]) => closeTodoTab(...args),
  updateTodoTabTitle: (...args: unknown[]) => updateTodoTabTitle(...args),
  openTodoTab: vi.fn(),
  closeAllTodoTabs: vi.fn(),
}))

import { TodoEditorTab } from "./todo-editor-tab"

const SAMPLE_TAB: TodoWorkspaceTab = {
  id: "todo:t-1",
  kind: "todo",
  todoId: "t-1",
  folderId: null,
  lifetime: "global",
  title: "Fix sidebar lag",
  description: "Fix sidebar lag",
  path: null,
  readonly: true,
  loading: false,
  saveState: "idle",
  saveError: null,
}

function renderEditor(active = true) {
  return render(
    <NextIntlClientProvider locale="en" messages={en}>
      <TodoEditorTab tab={SAMPLE_TAB} active={active} />
    </NextIntlClientProvider>
  )
}

describe("TodoEditorTab", () => {
  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  beforeEach(() => {
    getTerminalSession.mockResolvedValue({
      terminalId: "term-99",
      title: "Fix sidebar lag",
      folderId: 7,
      cwd: "/repo",
      agentId: "claude-code",
      running: true,
    })

    let serverTodo = {
      id: "t-1",
      revision: 2,
      title: "Fix sidebar lag",
      status: "open",
      due: "2026-12-16",
      schedule: null as Record<string, unknown> | null,
      last_run: {
        at: "2026-12-16T08:00:00Z",
        status: "running",
        agent_id: "claude-code",
        terminal_id: "term-99",
      } as Record<string, unknown> | null,
      project: null as string | null,
      target: null as Record<string, unknown> | null,
      markdown: "# Notes\n- [ ] Check trace",
    }

    runtimeBridgeOperation.mockImplementation(async ({ method, params }) => {
      if (method === "expert.devices") {
        return {
          ok: true,
          result: {
            localDeviceId: "dev-mac",
            localDeviceName: "MacBook",
            devices: [
              { id: "dev-mac", name: "MacBook", isLocal: true, online: true },
              {
                id: "dev-linux",
                name: "Linux Box",
                isLocal: false,
                online: true,
              },
            ],
          },
          meta: null,
        }
      }
      if (method === "personal.read") {
        return {
          ok: true,
          result: { ...serverTodo },
          meta: null,
        }
      }
      if (method === "personal.update") {
        if (params.revision && params.revision !== serverTodo.revision)
          return {
            ok: false,
            error: {
              message: "Todo changed remotely. Reload before saving.",
            },
          }
        serverTodo = {
          ...serverTodo,
          revision: serverTodo.revision + 1,
          ...(params.title !== undefined ? { title: params.title } : {}),
          ...(params.status !== undefined ? { status: params.status } : {}),
          ...(params.due !== undefined ? { due: params.due } : {}),
          ...(params.schedule !== undefined
            ? { schedule: params.schedule }
            : {}),
          ...(params.last_run !== undefined
            ? { last_run: params.last_run }
            : {}),
          ...(params.project !== undefined ? { project: params.project } : {}),
          ...(params.target !== undefined ? { target: params.target } : {}),
          ...(params.markdown !== undefined
            ? { markdown: params.markdown }
            : {}),
        }
        return {
          ok: true,
          result: { ...serverTodo },
          meta: null,
        }
      }
      if (method === "personal.remove") {
        return { ok: true, result: { removed: "t-1" }, meta: null }
      }
      return { ok: true, result: {}, meta: null }
    })
  })

  it("renders CodeEditor with Markdown Live Preview enabled and autosaves on blur", async () => {
    renderEditor()

    const titleInput = await screen.findByLabelText("Title")
    const editor = await screen.findByTestId("todo-markdown-editor")

    await waitFor(() => {
      expect(titleInput).toHaveValue("Fix sidebar lag")
      expect(editor).toHaveValue("# Notes\n- [ ] Check trace")
    })
    expect(useMarkdownLivePreview).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true })
    )
    expect(editor).toHaveAttribute("data-document-id", "todo:t-1")
    expect(editor).toHaveAttribute("data-has-live-preview", "true")
    expect(screen.getByText("Claude · Running")).toBeVisible()
    expect(screen.queryByRole("dialog")).toBeNull()

    fireEvent.change(editor, {
      target: { value: "## Stack\n```ts\nthrow new Error()\n```" },
    })
    fireEvent.blur(editor)

    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "personal.update",
          params: expect.objectContaining({
            id: "t-1",
            markdown: "## Stack\n```ts\nthrow new Error()\n```",
          }),
        })
      )
    )
  })

  it("keeps both sides when the body changed elsewhere while editing", async () => {
    renderEditor()
    const editor = await screen.findByTestId("todo-markdown-editor")
    await waitFor(() =>
      expect(editor).toHaveValue("# Notes\n- [ ] Check trace")
    )
    // Agent 记了一条，这边还没收到通知就打了勾
    await runtimeBridgeOperation({
      method: "personal.update",
      params: { id: "t-1", markdown: "# Notes\n- [ ] Check trace\n\nMistake" },
    })
    fireEvent.change(editor, {
      target: { value: "# Notes\n- [x] Check trace" },
    })
    fireEvent.blur(editor)
    const merged = "# Notes\n- [x] Check trace\n\nMistake"
    await waitFor(async () => {
      const { result } = await runtimeBridgeOperation({
        method: "personal.read",
        params: {},
      })
      expect(result.markdown).toBe(merged)
    })
    expect(editor).toHaveValue(merged)
  })

  it("flushes unsaved changes when switching away from the tab", async () => {
    const { rerender } = renderEditor(true)
    const titleInput = await screen.findByLabelText("Title")
    await waitFor(() => expect(titleInput).toHaveValue("Fix sidebar lag"))

    fireEvent.change(titleInput, { target: { value: "Fix sidebar freeze" } })

    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <TodoEditorTab tab={SAMPLE_TAB} active={false} />
      </NextIntlClientProvider>
    )

    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "personal.update",
          params: expect.objectContaining({
            id: "t-1",
            title: "Fix sidebar freeze",
          }),
        })
      )
    )
    expect(updateTodoTabTitle).toHaveBeenCalledWith("t-1", "Fix sidebar freeze")
  })

  it("lets user pick launchbar Agent & Expert in schedule popover, jump to running terminal, and stop a stuck run", async () => {
    const user = userEvent.setup()
    renderEditor()

    await waitFor(() =>
      expect(screen.getByTestId("todo-markdown-editor")).toHaveValue(
        "# Notes\n- [ ] Check trace"
      )
    )

    // 点击运行中徽标直达终端 Tab
    await user.click(screen.getByRole("button", { name: "Open terminal" }))
    await waitFor(() =>
      expect(getTerminalSession).toHaveBeenCalledWith("term-99")
    )
    expect(openTerminalTab).toHaveBeenCalled()

    // 点击停止按钮解除运行中状态
    await user.click(screen.getByRole("button", { name: "Stop" }))
    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "personal.update",
          params: expect.objectContaining({
            id: "t-1",
            last_run: expect.objectContaining({
              status: "failed",
              summary: "stopped",
              terminal_id: "term-99",
            }),
          }),
        })
      )
    )

    // 打开定时 Popover：设为每天 + 用快捷时间胶囊改 14:00 + 选项目目录 berth-dev
    await user.click(screen.getByRole("button", { name: "Schedule" }))
    await user.click(screen.getByRole("button", { name: "Daily" }))
    await user.click(screen.getByRole("button", { name: "14:00" }))

    await user.click(screen.getByRole("combobox", { name: "Directory" }))
    await user.click(await screen.findByRole("option", { name: "berth-dev" }))

    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "personal.update",
          params: expect.objectContaining({
            id: "t-1",
            target: { kind: "project", name: "berth-dev" },
            project: "/repo/berth-dev",
          }),
        })
      )
    )

    // 选定项目目录后，执行者下拉优先列出 ACP 专家并隐藏二次专家下拉
    await user.click(screen.getByRole("combobox", { name: "Runner" }))
    expect(await screen.findByText("Experts")).toBeInTheDocument()
    await user.click(screen.getByRole("option", { name: "Architect" }))

    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "personal.update",
          params: expect.objectContaining({
            id: "t-1",
            schedule: expect.objectContaining({
              kind: "daily",
              at: "14:00",
              enabled: true,
              member: "architect",
              device_id: "dev-mac",
              device_name: "MacBook",
            }),
          }),
        })
      )
    )

    expect(screen.queryByRole("combobox", { name: "Expert" })).toBeNull()
    expect(
      screen.getByText("Daily 14:00 · Architect · berth-dev")
    ).toBeInTheDocument()

    // 切换执行设备为 Linux Box
    await user.click(screen.getByRole("combobox", { name: "Device" }))
    await user.click(await screen.findByRole("option", { name: "Linux Box" }))
    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "personal.update",
          params: expect.objectContaining({
            id: "t-1",
            schedule: expect.objectContaining({
              device_id: "dev-linux",
              device_name: "Linux Box",
            }),
          }),
        })
      )
    )

    // 切回终端 Agent（Codex）后清除 member，并恢复专家二次下拉
    await user.click(screen.getByRole("combobox", { name: "Runner" }))
    await user.click(await screen.findByRole("option", { name: "Codex" }))

    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "personal.update",
          params: expect.objectContaining({
            id: "t-1",
            schedule: expect.objectContaining({
              kind: "daily",
              at: "14:00",
              enabled: true,
              agent_id: "codex",
            }),
          }),
        })
      )
    )

    expect(screen.getByRole("combobox", { name: "Expert" })).toBeVisible()
    expect(
      screen.getByText("Daily 14:00 · Codex · berth-dev")
    ).toBeInTheDocument()

    // 切回跟随默认（target: null, project: null）
    await user.click(screen.getByRole("combobox", { name: "Directory" }))
    await user.click(
      await screen.findByRole("option", { name: /Follow default/ })
    )

    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "personal.update",
          params: expect.objectContaining({
            id: "t-1",
            target: null,
            project: null,
          }),
        })
      )
    )

    // 确保不存在任何原生 date/time input
    expect(document.querySelector('input[type="date"]')).toBeNull()
    expect(document.querySelector('input[type="time"]')).toBeNull()

    // 删除并关闭 Tab
    await user.click(screen.getByRole("button", { name: "Delete" }))
    await waitFor(() =>
      expect(runtimeBridgeOperation).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "personal.remove",
          params: expect.objectContaining({ id: "t-1" }),
        })
      )
    )
    expect(closeTodoTab).toHaveBeenCalledWith("t-1")
  })
})
