import { getTransport } from "@/lib/transport"

export type ToolAssetDiagnostic = {
  location: string
  message: string
}

export type PluginRepository = {
  id: string
  name: string
  url: string
  enabled: boolean
  builtin: boolean
}

export type CatalogRepositoryStatus = PluginRepository & {
  pluginCount: number
  error?: string | null
}

export type ToolAssetSummary = {
  id: string
  name: string
  description?: string | null
  /** `tool.json` 的 `version`（旧包为 `revision`）。 */
  version?: string | null
  protocol?: string | null
  enginesBerth?: string | null
  permissions?: string[]
  tags?: string[]
  homepage?: string | null
  source?: string | null
  rev?: string | null
  /** 接入了宿主哪些位置（与 `berth tools check` 同源）。 */
  contributes: string[]
  enabled: boolean
  diagnostics: ToolAssetDiagnostic[]
}

export type ToolPackageSkill = {
  name: string
  description?: string | null
}

export type ToolViewSummary = {
  id: string
  title: string | Record<string, string>
  location: string
  kind: string
}

export type ToolEditorSummary = {
  id: string
  title: string | Record<string, string>
  suffixes: string[]
  embed: boolean
}

export type SettingOption = {
  value: string
  label: string | Record<string, string>
}

export type SettingField = {
  key: string
  label: string | Record<string, string>
  description?: string | Record<string, string> | null
  type:
    | "string"
    | "secret"
    | "number"
    | "boolean"
    | "select"
    | "url"
    | "textarea"
    | "json"
  group?: string | Record<string, string> | null
  placeholder?: string | Record<string, string> | null
  default?: unknown
  required: boolean
  options: SettingOption[]
  min?: number | null
  max?: number | null
}

export type SettingAction = {
  id: string
  label: string | Record<string, string>
  description?: string | Record<string, string> | null
  input: unknown
}

export type PluginSettingsSpec = {
  page?: string | null
  script?: string | null
  storageKey?: string | null
  fields: SettingField[]
  actions: SettingAction[]
}

export type PluginSettingEntry = {
  value: unknown
  default?: unknown
  saved: boolean
  secret?: boolean
}

export type ToolAssetDetail = {
  summary: ToolAssetSummary
  directory: string
  stateDirectory?: string
  stateFiles?: string[]
  raw: unknown
  usage?: string | null
  skills?: ToolPackageSkill[]
  views?: ToolViewSummary[]
  editors?: ToolEditorSummary[]
  settings?: PluginSettingsSpec | null
}

/** 插件仓库里的一个插件条目。 */
export type ToolCatalogEntry = {
  /** 传给 `install` 的来源。 */
  source: string
  repositoryId?: string
  repositoryName?: string
  id: string
  name: string
  description?: string | null
  version?: string | null
  /** 包内 `icon.svg|icon.png` 的 data URL。 */
  icon?: string | null
  installed: boolean
  /** 本机已装包的版本；与 `version` 不同即可更新。 */
  installedVersion?: string | null
  /** 本机已装包的来源。 */
  installedSource?: string | null
}

export type ToolAssetsRequest =
  | { type: "list" }
  | { type: "load"; id: string }
  | { type: "set_enabled"; id: string; enabled: boolean }
  | { type: "pack"; id: string; path: string }
  | { type: "catalog"; repositoryId?: string }
  | { type: "install"; source: string }
  | { type: "update"; id: string }
  | { type: "remove"; id: string }
  | { type: "list_repositories" }
  | { type: "add_repository"; name: string; url: string }
  | {
      type: "update_repository"
      id: string
      name?: string
      url?: string
      enabled?: boolean
    }
  | { type: "remove_repository"; id: string }
  | { type: "set_directory"; directory: string | null; migrate: boolean }
  | { type: "load_storage"; id: string }
  | { type: "save_storage"; id: string; data: Record<string, unknown> }
  | { type: "reset_storage"; id: string }
  | { type: "settings_load"; id: string }
  | { type: "settings_set"; id: string; key: string; value: unknown }
  | { type: "settings_unset"; id: string; key: string }
  | { type: "settings_action"; id: string; actionId: string }

export type ToolAssetsResponse =
  | {
      type: "list"
      tools: ToolAssetSummary[]
      directory: string
      defaultDirectory?: string
      isCustomDirectory?: boolean
      repositories?: PluginRepository[]
    }
  | { type: "detail"; detail: ToolAssetDetail }
  | { type: "packed"; path: string }
  | {
      type: "catalog"
      repository: string
      repositories?: CatalogRepositoryStatus[]
      plugins: ToolCatalogEntry[]
    }
  | { type: "repositories"; repositories: PluginRepository[] }
  | {
      type: "directory_updated"
      directory: string
      defaultDirectory: string
      isCustomDirectory: boolean
      migrated: string[]
      skipped: string[]
      tools: ToolAssetSummary[]
    }
  | {
      type: "storage"
      directory: string
      files: string[]
      data: Record<string, unknown>
    }
  | { type: "settings_state"; values: Record<string, PluginSettingEntry> }
  | { type: "settings_action_result"; result: unknown }

export function toolAssets(
  request: ToolAssetsRequest
): Promise<ToolAssetsResponse> {
  return getTransport().call<ToolAssetsResponse>("tool_assets", { request })
}
