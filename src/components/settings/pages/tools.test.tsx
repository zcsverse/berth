import { render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { NextIntlClientProvider } from "next-intl"
import { beforeEach, describe, expect, it, vi } from "vitest"

import en from "@/i18n/messages/en.json"
import { useStatusBarLaunchStore } from "@/stores/agent-launch-store"
import { useToolsSettingsStore } from "@/stores/tools-settings-store"
import { ToolsSettingsPage } from "./tools"

const toolAssets = vi.fn()

vi.mock("@/lib/transport/tool-assets", () => ({
  toolAssets: (...args: unknown[]) => toolAssets(...args),
}))

const getPreviewToolStatus = vi.fn()
const installPreviewTool = vi.fn()
const checkToolUpdate = vi.fn()

vi.mock("@/lib/api", () => ({
  getPreviewToolStatus: (...args: unknown[]) => getPreviewToolStatus(...args),
  installPreviewTool: (...args: unknown[]) => installPreviewTool(...args),
  checkToolUpdate: (...args: unknown[]) => checkToolUpdate(...args),
}))

vi.mock("@/lib/transport", () => ({
  getTransport: () => ({ subscribe: () => Promise.resolve(() => undefined) }),
}))

const saveFileDialog = vi.fn()
const openFileDialog = vi.fn()
const confirmDialog = vi.fn()

vi.mock("@/lib/platform", () => ({
  isLocalDesktop: () => true,
  subscribe: () => Promise.resolve(() => undefined),
  openPath: vi.fn(),
  openUrl: vi.fn(),
  revealItemInDir: vi.fn(),
  saveFileDialog: (...args: unknown[]) => saveFileDialog(...args),
  openFileDialog: (...args: unknown[]) => openFileDialog(...args),
  confirmDialog: (...args: unknown[]) => confirmDialog(...args),
}))

vi.mock("@/components/ai-elements/message", () => ({
  MessageResponse: ({ children }: { children: string }) => (
    <div>{children}</div>
  ),
}))

describe("ToolsSettingsPage", () => {
  beforeEach(() => {
    // SettingsSplit 用 matchMedia 判断窄屏；jsdom 没有这个 API。
    window.matchMedia = vi.fn().mockReturnValue({
      matches: false,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    })
    useToolsSettingsStore.setState({
      selectedToolId: null,
      programs: {},
      updateChecks: {},
      latestPlugins: null,
    })
    useStatusBarLaunchStore.setState({ activeLaunchAgentId: null })
    checkToolUpdate.mockReset().mockResolvedValue(null)
    installPreviewTool.mockReset()
    toolAssets.mockReset()
    toolAssets.mockImplementation(
      (request: { type: string; enabled?: boolean }) => {
        if (request.type === "pack") return Promise.resolve({ type: "packed" })
        if (
          request.type === "list" ||
          request.type === "set_enabled" ||
          request.type === "remove"
        ) {
          return Promise.resolve({
            type: "list",
            directory: "/home/user/.berth/tools",
            tools: [
              {
                id: "codex",
                name: "Codex CLI",
                description: "Coding agent",
                protocol: "berth.tool/1",
                contributes: ["launchbar", "agent"],
                enabled: request.enabled ?? true,
                diagnostics: [],
              },
            ],
          })
        }
        return Promise.resolve({
          type: "detail",
          detail: {
            summary: {
              id: "codex",
              name: "Codex CLI",
              description: "Coding agent",
              version: "1.0.0",
              protocol: "berth.tool/1",
              contributes: ["launchbar", "agent"],
              enabled: true,
              diagnostics: [],
            },
            directory: "/home/user/.berth/tools/codex",
            usage: "# Usage\nRun Codex from the launch bar",
            raw: {
              extensions: { "org.berth.agent": { projectType: "codex" } },
              configuration: { model: {} },
              resources: {},
              evidence: {},
              knowledge: {},
              views: {},
            },
          },
        })
      }
    )
  })

  it("groups agents and opens an agent's launch bar from its page", async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ToolsSettingsPage />
      </NextIntlClientProvider>
    )

    await user.click(
      await screen.findByRole("button", { name: en.ToolsSettings.launchTitle })
    )
    expect(useStatusBarLaunchStore.getState().activeLaunchAgentId).toBe("codex")
    expect(screen.getByText("Agents")).toBeInTheDocument()
    expect(screen.getByText("/home/user/.berth/tools")).toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "For agents" }))
    expect(
      await screen.findByText(/Run Codex from the launch bar/)
    ).toBeInTheDocument()
  })

  it("packs a plugin into a zip named after its id and version", async () => {
    const user = userEvent.setup()
    saveFileDialog.mockResolvedValue("/tmp/codex-1.0.0.zip")
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ToolsSettingsPage />
      </NextIntlClientProvider>
    )

    expect(await screen.findByText("v1.0.0")).toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Develop" }))
    await user.click(await screen.findByRole("button", { name: "Pack" }))
    expect(saveFileDialog).toHaveBeenCalledWith(
      expect.objectContaining({ defaultPath: "codex-1.0.0.zip" })
    )
    expect(toolAssets).toHaveBeenCalledWith({
      type: "pack",
      id: "codex",
      path: "/tmp/codex-1.0.0.zip",
    })
  })

  it("disables a plugin and marks it in the list", async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ToolsSettingsPage />
      </NextIntlClientProvider>
    )

    await user.click(await screen.findByRole("switch"))
    expect(toolAssets).toHaveBeenCalledWith({
      type: "set_enabled",
      id: "codex",
      enabled: false,
    })
    expect(await screen.findByText("Disabled")).toBeInTheDocument()
    expect(screen.getByRole("switch")).toHaveAttribute(
      "data-state",
      "unchecked"
    )
  })

  it("shows a missing program and installs it by tool id", async () => {
    const officecli = {
      id: "officecli",
      name: "OfficeCLI",
      protocol: "berth.tool/1",
      contributes: ["guide", "install"],
      enabled: true,
      diagnostics: [],
    }
    toolAssets.mockImplementation((request: { type: string }) =>
      Promise.resolve(
        request.type === "list"
          ? { type: "list", directory: "/t", tools: [officecli] }
          : {
              type: "detail",
              detail: {
                summary: officecli,
                directory: "/t/officecli",
                raw: {},
              },
            }
      )
    )
    getPreviewToolStatus.mockResolvedValue({
      installed: false,
      version: null,
      path: null,
      runtimeError: null,
      installScript: true,
      canUpdate: false,
    })
    installPreviewTool.mockResolvedValue({
      installed: true,
      version: "1.0.152",
      path: "/home/user/.local/bin/officecli",
      runtimeError: null,
      installScript: true,
      canUpdate: true,
    })
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ToolsSettingsPage />
      </NextIntlClientProvider>
    )

    expect(
      await screen.findByText("Provides usage instructions for agents")
    ).toBeInTheDocument()
    // 程序没装只在详情里说；左栏说的是插件，插件装着
    expect(await screen.findAllByText("Not installed")).toHaveLength(1)
    expect(
      within(screen.getByRole("complementary")).queryByText("Not installed")
    ).toBeNull()
    await user.click(await screen.findByRole("button", { name: "Install" }))
    expect(installPreviewTool).toHaveBeenCalledWith(
      expect.any(String),
      "officecli",
      false
    )
    expect(
      await screen.findByText("1.0.152 installed and working")
    ).toBeInTheDocument()
  })

  it("shows a newer release and updates through the plugin", async () => {
    const claude = {
      id: "claude",
      name: "Claude Code",
      protocol: "berth.tool/1",
      contributes: ["install"],
      enabled: true,
      diagnostics: [],
    }
    toolAssets.mockImplementation((request: { type: string }) =>
      Promise.resolve(
        request.type === "list"
          ? { type: "list", directory: "/t", tools: [claude] }
          : {
              type: "detail",
              detail: { summary: claude, directory: "/t/claude", raw: {} },
            }
      )
    )
    const installed = (version: string) => ({
      installed: true,
      version,
      path: "/bin/claude",
      runtimeError: null,
      installScript: false,
      canUpdate: true,
    })
    getPreviewToolStatus.mockResolvedValue(installed("2.1.284 (Claude Code)"))
    checkToolUpdate
      .mockResolvedValueOnce({ latest: "2.1.288", updateAvailable: true })
      .mockResolvedValueOnce({ latest: "2.1.288", updateAvailable: false })
    installPreviewTool.mockResolvedValue(installed("2.1.288 (Claude Code)"))
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ToolsSettingsPage />
      </NextIntlClientProvider>
    )

    expect(await screen.findByText("2.1.288 available")).toBeInTheDocument()
    expect(
      within(screen.getByRole("complementary")).queryByText(/2\.1\.288/)
    ).toBeNull()
    await user.click(screen.getByRole("button", { name: "Update" }))
    expect(installPreviewTool).toHaveBeenCalledWith(
      expect.any(String),
      "claude",
      true
    )
    expect(await screen.findByText("Up to date")).toBeInTheDocument()
    expect(checkToolUpdate).toHaveBeenCalledTimes(2)
  })

  it("opens the plugin repository when nothing is installed and installs from it", async () => {
    const pi = {
      id: "pi",
      name: "Pi",
      contributes: ["agent"],
      enabled: true,
      diagnostics: [],
    }
    let tools: unknown[] = []
    toolAssets.mockImplementation((request: { type: string }) => {
      if (request.type === "catalog") {
        return Promise.resolve({
          type: "catalog",
          repository: "https://github.com/zcsverse/berth-plugins",
          plugins: [
            {
              source: "https://github.com/zcsverse/berth-plugins#pi",
              id: "pi",
              name: "Pi",
              description: "Pi coding agent",
              version: "1.0.0",
              icon: "data:image/svg+xml;base64,PHN2Zy8+",
              installed: false,
            },
          ],
        })
      }
      if (request.type === "install") tools = [pi]
      if (request.type === "detail" || request.type === "load") {
        return Promise.resolve({
          type: "detail",
          detail: { summary: pi, directory: "/t/pi", raw: {} },
        })
      }
      return Promise.resolve({ type: "list", directory: "/t", tools })
    })
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ToolsSettingsPage />
      </NextIntlClientProvider>
    )

    expect(await screen.findByText("Pi coding agent")).toBeInTheDocument()
    await user.click(screen.getByRole("button", { name: "Install" }))
    expect(toolAssets).toHaveBeenCalledWith({
      type: "install",
      source: "https://github.com/zcsverse/berth-plugins#pi",
    })
    expect(
      await screen.findByRole("button", { name: "Installed" })
    ).toBeInTheDocument()
  })

  it("updates an installed plugin whose repository version is newer", async () => {
    toolAssets.mockImplementation((request: { type: string }) => {
      if (request.type === "catalog") {
        return Promise.resolve({
          type: "catalog",
          repository: "https://github.com/zcsverse/berth-plugins",
          plugins: [
            {
              source: "https://github.com/zcsverse/berth-plugins#pi",
              id: "pi",
              name: "Pi",
              description: "Pi coding agent",
              version: "1.1.0",
              installed: true,
              installedVersion: "1.0.0",
            },
          ],
        })
      }
      return Promise.resolve({ type: "list", directory: "/t", tools: [] })
    })
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ToolsSettingsPage />
      </NextIntlClientProvider>
    )

    await user.click(await screen.findByRole("button", { name: "Update" }))
    expect(toolAssets).toHaveBeenCalledWith({ type: "update", id: "pi" })
    expect(
      await screen.findByRole("button", { name: "Installed" })
    ).toBeInTheDocument()
  })

  it("removes a plugin only after confirming", async () => {
    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ToolsSettingsPage />
      </NextIntlClientProvider>
    )

    await user.click(await screen.findByRole("tab", { name: "Develop" }))
    await user.click(
      await screen.findByRole("button", { name: "Remove plugin" })
    )
    expect(toolAssets).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "remove" })
    )
    expect(screen.getByText("Remove Codex CLI?")).toBeInTheDocument()
    await user.click(
      within(screen.getByRole("alertdialog")).getByRole("button", {
        name: "Remove",
      })
    )
    expect(toolAssets).toHaveBeenCalledWith({ type: "remove", id: "codex" })
  })

  it("adds a custom plugin repository and displays aggregated entries", async () => {
    let repos = [
      {
        id: "official",
        name: "Berth Official",
        url: "https://github.com/zcsverse/berth-plugins",
        enabled: true,
        builtin: true,
        pluginCount: 1,
      },
    ]
    toolAssets.mockImplementation(
      (request: { type: string; name?: string; url?: string }) => {
        if (request.type === "list") {
          return Promise.resolve({
            type: "list",
            directory: "/t",
            defaultDirectory: "/t",
            isCustomDirectory: false,
            repositories: repos,
            tools: [],
          })
        }
        if (request.type === "add_repository") {
          repos = [
            ...repos,
            {
              id: "my-repo",
              name: request.name || "my-repo",
              url: request.url ?? "",
              enabled: true,
              builtin: false,
              pluginCount: 1,
            },
          ]
          return Promise.resolve({ type: "repositories", repositories: repos })
        }
        if (request.type === "catalog") {
          const plugins = [
            {
              source: "https://github.com/zcsverse/berth-plugins#pi",
              repositoryId: "official",
              repositoryName: "Berth Official",
              id: "pi",
              name: "Pi",
              version: "1.0.0",
              installed: false,
            },
            ...(repos.length > 1
              ? [
                  {
                    source: "https://github.com/acme/custom-plugins#acme-tool",
                    repositoryId: "my-repo",
                    repositoryName: "Acme Plugins",
                    id: "acme-tool",
                    name: "Acme Tool",
                    version: "0.2.0",
                    installed: false,
                  },
                ]
              : []),
          ]
          return Promise.resolve({
            type: "catalog",
            repository: repos[0].url,
            repositories: repos,
            plugins,
          })
        }
        return Promise.resolve({ type: "list", directory: "/t", tools: [] })
      }
    )

    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ToolsSettingsPage />
      </NextIntlClientProvider>
    )

    await user.click(
      await screen.findByRole("button", { name: "Manage repositories" })
    )
    await user.type(
      screen.getByPlaceholderText("Repository name (optional)"),
      "Acme Plugins"
    )
    await user.type(
      screen.getByPlaceholderText(
        "Git repo URL (https://, git@, #subdir, or local path)"
      ),
      "https://github.com/acme/custom-plugins"
    )
    await user.click(screen.getByRole("button", { name: "Add repository" }))

    expect(toolAssets).toHaveBeenCalledWith({
      type: "add_repository",
      name: "Acme Plugins",
      url: "https://github.com/acme/custom-plugins",
    })
    expect(await screen.findByText("Acme Tool")).toBeInTheDocument()
  })

  it("changes the installed plugins directory with migration", async () => {
    toolAssets.mockImplementation((request: { type: string }) => {
      if (request.type === "set_directory") {
        return Promise.resolve({
          type: "directory_updated",
          directory: "/data/my-plugins",
          defaultDirectory: "/home/user/.berth/tools",
          isCustomDirectory: true,
          migrated: ["codex"],
          skipped: [],
          tools: [
            {
              id: "codex",
              name: "Codex CLI",
              contributes: ["agent"],
              enabled: true,
              diagnostics: [],
            },
          ],
        })
      }
      if (request.type === "list") {
        return Promise.resolve({
          type: "list",
          directory: "/home/user/.berth/tools",
          defaultDirectory: "/home/user/.berth/tools",
          isCustomDirectory: false,
          tools: [
            {
              id: "codex",
              name: "Codex CLI",
              contributes: ["agent"],
              enabled: true,
              diagnostics: [],
            },
          ],
        })
      }
      return Promise.resolve({
        type: "detail",
        detail: {
          summary: {
            id: "codex",
            name: "Codex CLI",
            contributes: ["agent"],
            enabled: true,
            diagnostics: [],
          },
          directory: "/data/my-plugins/codex",
          raw: {},
        },
      })
    })

    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ToolsSettingsPage />
      </NextIntlClientProvider>
    )

    await user.click(
      await screen.findByRole("button", { name: "Change folder" })
    )
    const input = screen.getByLabelText("Plugin install directory")
    await user.clear(input)
    await user.type(input, "/data/my-plugins")
    await user.click(screen.getByRole("button", { name: "Apply folder" }))

    expect(toolAssets).toHaveBeenCalledWith({
      type: "set_directory",
      directory: "/data/my-plugins",
      migrate: true,
    })
    expect(await screen.findByText("/data/my-plugins")).toBeInTheDocument()
    expect(screen.getByText("Custom folder")).toBeInTheDocument()
  })

  it("renders rich capabilities and lets users edit declarative settings and storage", async () => {
    const searchSummary = {
      id: "smart-search",
      name: "Smart Search",
      version: "0.1.2",
      enginesBerth: ">=0.38.5",
      permissions: ["network", "project.files"],
      source: "https://github.com/zcsverse/berth-plugins#smart-search",
      rev: "abcdef1234567890",
      contributes: ["view", "settings"],
      enabled: true,
      diagnostics: [],
    }
    let settingValues: Record<
      string,
      { value: unknown; default?: unknown; saved: boolean; secret?: boolean }
    > = {
      XAI_API_KEY: { value: null, default: null, saved: false, secret: true },
      MODE: { value: null, default: "balanced", saved: false, secret: false },
    }
    let storageData: Record<string, unknown> = {}

    toolAssets.mockImplementation(
      (request: {
        type: string
        key?: string
        value?: unknown
        data?: Record<string, unknown>
      }) => {
        if (request.type === "list") {
          return Promise.resolve({
            type: "list",
            directory: "/t",
            tools: [searchSummary],
          })
        }
        if (request.type === "load") {
          return Promise.resolve({
            type: "detail",
            detail: {
              summary: searchSummary,
              directory: "/t/smart-search",
              stateDirectory: "/state/smart-search",
              stateFiles: ["config.json"],
              raw: {},
              views: [
                {
                  id: "search",
                  title: { en: "Search", "zh-CN": "搜索" },
                  location: "sidebar",
                  kind: "page",
                },
              ],
              editors: [],
              skills: [{ name: "web-search", description: "Search the web" }],
              settings: {
                script: "private/config.js",
                fields: [
                  {
                    key: "XAI_API_KEY",
                    label: "xAI API Key",
                    type: "secret",
                    group: "AI Search",
                    required: false,
                    options: [],
                  },
                  {
                    key: "MODE",
                    label: "Mode",
                    type: "select",
                    group: "AI Search",
                    default: "balanced",
                    required: false,
                    options: [
                      { value: "fast", label: "Fast" },
                      { value: "balanced", label: "Balanced" },
                    ],
                  },
                ],
                actions: [
                  {
                    id: "test",
                    label: "Test connections",
                    input: { action: "test" },
                  },
                ],
              },
            },
          })
        }
        if (request.type === "settings_load") {
          return Promise.resolve({
            type: "settings_state",
            values: settingValues,
          })
        }
        if (request.type === "settings_set" && request.key) {
          settingValues = {
            ...settingValues,
            [request.key]: {
              value: request.key === "XAI_API_KEY" ? "…9999" : request.value,
              saved: true,
              secret: request.key === "XAI_API_KEY",
            },
          }
          return Promise.resolve({
            type: "settings_state",
            values: settingValues,
          })
        }
        if (request.type === "settings_action") {
          return Promise.resolve({
            type: "settings_action_result",
            result: { ok: true, reachable: true },
          })
        }
        if (request.type === "load_storage") {
          return Promise.resolve({
            type: "storage",
            directory: "/state/smart-search",
            files: ["config.json"],
            data: storageData,
          })
        }
        if (request.type === "save_storage") {
          storageData = request.data ?? {}
          return Promise.resolve({
            type: "storage",
            directory: "/state/smart-search",
            files: ["config.json", "storage.json"],
            data: storageData,
          })
        }
        return Promise.resolve({
          type: "list",
          directory: "/t",
          tools: [searchSummary],
        })
      }
    )

    const user = userEvent.setup()
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ToolsSettingsPage />
      </NextIntlClientProvider>
    )

    // 概览页展示视图、技能、权限
    expect(await screen.findByText("Search (Sidebar)")).toBeInTheDocument()
    expect(screen.getByText("web-search")).toBeInTheDocument()
    expect(screen.getByTitle("project.files")).toBeInTheDocument()

    // 切换到配置标签页，保存 secret 字段并运行快捷动作
    await user.click(screen.getByRole("tab", { name: "Configure" }))
    const keyInput = await screen.findByLabelText("xAI API Key")
    await user.type(keyInput, "xai-secret-9999")
    await user.click(screen.getByRole("button", { name: "Save" }))
    expect(toolAssets).toHaveBeenCalledWith({
      type: "settings_set",
      id: "smart-search",
      key: "XAI_API_KEY",
      value: "xai-secret-9999",
    })
    expect(await screen.findByText("Configured (…9999)")).toBeInTheDocument()

    await user.click(screen.getByRole("button", { name: "Test connections" }))
    expect(toolAssets).toHaveBeenCalledWith({
      type: "settings_action",
      id: "smart-search",
      actionId: "test",
    })
    expect(await screen.findByText(/"reachable": true/)).toBeInTheDocument()

    // 通用 storage.json 键值写入
    await user.click(screen.getByRole("tab", { name: "Develop" }))
    await user.type(
      screen.getByPlaceholderText("Key name (e.g. apiUrl)"),
      "customFlag"
    )
    await user.type(
      screen.getByPlaceholderText("Value (string, number, boolean, or JSON)"),
      "true"
    )
    await user.click(screen.getByRole("button", { name: "Add" }))
    expect(toolAssets).toHaveBeenCalledWith({
      type: "save_storage",
      id: "smart-search",
      data: { customFlag: true },
    })
  })

  /** 一个归组网管的插件；`access` 决定本机能不能改。 */
  function shared(manage: boolean) {
    const summary = {
      id: "codex",
      name: "Codex CLI",
      version: "1.0.0",
      source: "https://github.com/zcsverse/berth-plugins#codex",
      contributes: ["agent"],
      enabled: true,
      diagnostics: [],
      hub: { version: "1.0.0", managed: true, canRollback: true },
    }
    toolAssets.mockImplementation((request: { type: string }) =>
      Promise.resolve(
        request.type === "load"
          ? {
              type: "detail",
              detail: {
                summary,
                directory: "/t/codex",
                raw: {},
                publishable: false,
              },
            }
          : {
              type: "list",
              directory: "/t",
              tools: [summary],
              access: { manage, install: manage },
            }
      )
    )
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ToolsSettingsPage />
      </NextIntlClientProvider>
    )
  }

  it("shows shared plugins read-only on a member device", async () => {
    const user = userEvent.setup()
    shared(false)
    expect(await screen.findByRole("switch")).toBeDisabled()
    for (const name of ["Update plugin", "Restore previous version"])
      expect(screen.queryByRole("button", { name })).toBeNull()
    expect(screen.queryByText("Plugin repository")).toBeNull()
    await user.click(screen.getByRole("tab", { name: "Develop" }))
    expect(screen.queryByRole("button", { name: "Remove plugin" })).toBeNull()
  })

  it("restores the previous network version from a managing device", async () => {
    const user = userEvent.setup()
    shared(true)
    await user.click(
      await screen.findByRole("button", { name: "Restore previous version" })
    )
    expect(toolAssets).toHaveBeenCalledWith({ type: "rollback", id: "codex" })
    expect(screen.getByRole("switch")).toBeEnabled()
    await user.click(screen.getByRole("tab", { name: "Develop" }))
    await user.click(screen.getByRole("button", { name: "Remove plugin" }))
    expect(
      screen.getByText("This removes the plugin from every device in the mesh.")
    ).toBeInTheDocument()
  })

  /** 本机装着 1.2.0，仓库里是 `latest`。 */
  function withRepository(latest: string, extra: object = {}) {
    const source = "https://github.com/zcsverse/berth-plugins#gh"
    const summary = {
      id: "gh",
      name: "GitHub",
      version: "1.2.0",
      source,
      contributes: ["install"],
      enabled: true,
      diagnostics: [],
      ...extra,
    }
    getPreviewToolStatus.mockResolvedValue(null)
    toolAssets.mockImplementation((request: { type: string }) =>
      Promise.resolve(
        request.type === "catalog"
          ? {
              type: "catalog",
              repository: "https://github.com/zcsverse/berth-plugins",
              plugins: [
                {
                  source,
                  id: "gh",
                  name: "GitHub",
                  version: latest,
                  installed: true,
                  installedVersion: "1.2.0",
                },
              ],
            }
          : request.type === "load"
            ? {
                type: "detail",
                detail: { summary, directory: "/t/gh", raw: {} },
              }
            : { type: "list", directory: "/t", tools: [summary] }
      )
    )
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <ToolsSettingsPage />
      </NextIntlClientProvider>
    )
  }

  it("shows the plugin's own update in the list and updates from its header", async () => {
    const user = userEvent.setup()
    withRepository("1.10.0")
    const list = await screen.findByRole("complementary")
    expect(await within(list).findByText(/1\.10\.0/)).toBeInTheDocument()
    await user.click(
      await screen.findByRole("button", { name: "Update to 1.10.0" })
    )
    expect(toolAssets).toHaveBeenCalledWith({ type: "update", id: "gh" })
  })

  it("offers neither update nor removal for a plugin from the source repository", async () => {
    const user = userEvent.setup()
    withRepository("1.10.0", { fromSource: true })
    expect(await screen.findByText("Local source")).toBeInTheDocument()
    await user.click(screen.getByRole("tab", { name: "Develop" }))
    expect(screen.queryByRole("button", { name: "Remove plugin" })).toBeNull()
    // 打开仓库页让版本进来，回到详情仍没有更新
    await user.click(screen.getByText("Plugin repository"))
    expect(
      await screen.findByRole("button", { name: "Installed" })
    ).toBeInTheDocument()
    expect(screen.queryByText(/Update to|Update available/)).toBeNull()
  })

  it("does not offer an older repository version as an update", async () => {
    const user = userEvent.setup()
    withRepository("1.1.9")
    await user.click(await screen.findByText("Plugin repository"))
    expect(
      await screen.findByRole("button", { name: "Installed" })
    ).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "Update" })).toBeNull()
  })

  it("says a mesh plugin this device lacks is not installed", async () => {
    withRepository("1.2.0", {
      installed: false,
      hub: {
        version: "1.2.0",
        managed: true,
        canRollback: false,
        requires: ">=99",
      },
    })
    const list = await screen.findByRole("complementary")
    expect(await within(list).findByText(/Not installed/)).toBeInTheDocument()
  })
})
