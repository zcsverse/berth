"use client"

import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react"
import {
  AlertTriangle,
  Check,
  Code2,
  FolderOpen,
  KeyRound,
  Loader2,
  Play,
  Plus,
  RotateCcw,
  Save,
  Table2,
  Trash2,
} from "lucide-react"
import { useLocale, useTranslations } from "next-intl"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { toErrorMessage } from "@/lib/app-error"
import { toast } from "@/lib/notify"
import { confirmDialog, openPath } from "@/lib/platform"
import {
  toolAssets,
  type PluginSettingEntry,
  type PluginSettingsSpec,
  type SettingAction,
  type SettingField,
  type ToolAssetDetail,
} from "@/lib/transport/tool-assets"
import type { PageHost } from "@/lib/plugins/plugin-page"
import { Card, InstallStatus, resolveLocalized } from "./shared"

const PluginPageFrame = lazy(() =>
  import("@/components/plugins/plugin-page-frame").then((m) => ({
    default: m.PluginPageFrame,
  }))
)

function parseUserValue(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === "") return ""
  if (trimmed === "true") return true
  if (trimmed === "false") return false
  if (trimmed === "null") return null
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) return Number(trimmed)
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.parse(trimmed)
    } catch {
      return raw
    }
  }
  return raw
}

function formatDisplayValue(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value)
  }
  return JSON.stringify(value)
}

/** 第 1 层声明式插件配置表单（由 `contributes.settings` 驱动）。 */
function DeclarativeSettingsSection({
  pluginId,
  spec,
}: {
  pluginId: string
  spec: PluginSettingsSpec
}) {
  const t = useTranslations("ToolsSettings")
  const locale = useLocale()
  const [values, setValues] = useState<Record<string, PluginSettingEntry>>({})
  const [drafts, setDrafts] = useState<Record<string, string>>({})
  const [loading, setLoading] = useState(true)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [runningAction, setRunningAction] = useState<string | null>(null)
  const [actionOutput, setActionOutput] = useState<{
    actionId: string
    result: unknown
  } | null>(null)
  const [error, setError] = useState<string | null>(null)

  const hydrateDrafts = useCallback(
    (nextValues: Record<string, PluginSettingEntry>) => {
      const nextDrafts: Record<string, string> = {}
      for (const field of spec.fields) {
        const entry = nextValues[field.key]
        if (field.type === "secret") {
          nextDrafts[field.key] = ""
        } else if (entry?.saved) {
          nextDrafts[field.key] = formatDisplayValue(entry.value)
        } else {
          nextDrafts[field.key] = ""
        }
      }
      setDrafts(nextDrafts)
    },
    [spec.fields]
  )

  const loadSettings = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const response = await toolAssets({
        type: "settings_load",
        id: pluginId,
      })
      if (response.type !== "settings_state") {
        throw new Error(t("unexpectedResponse"))
      }
      setValues(response.values)
      hydrateDrafts(response.values)
    } catch (cause) {
      setError(toErrorMessage(cause))
    } finally {
      setLoading(false)
    }
  }, [hydrateDrafts, pluginId, t])

  useEffect(() => {
    void loadSettings()
  }, [loadSettings])

  const saveField = async (field: SettingField, rawValue: unknown) => {
    setBusyKey(field.key)
    setError(null)
    try {
      let prepared: unknown = rawValue
      if (field.type === "number" && typeof rawValue === "string") {
        const num = Number(rawValue.trim())
        if (!Number.isFinite(num)) {
          throw new Error(`${field.key}: invalid number`)
        }
        prepared = spec.script ? rawValue.trim() : num
      } else if (field.type === "json" && typeof rawValue === "string") {
        prepared = JSON.parse(rawValue)
      }
      const response = await toolAssets({
        type: "settings_set",
        id: pluginId,
        key: field.key,
        value: prepared,
      })
      if (response.type !== "settings_state") {
        throw new Error(t("unexpectedResponse"))
      }
      setValues(response.values)
      hydrateDrafts(response.values)
      toast.success(
        t("configSaved", {
          key: resolveLocalized(field.label, locale) || field.key,
        })
      )
    } catch (cause) {
      setError(toErrorMessage(cause))
    } finally {
      setBusyKey(null)
    }
  }

  const clearField = async (field: SettingField) => {
    setBusyKey(field.key)
    setError(null)
    try {
      const response = await toolAssets({
        type: "settings_unset",
        id: pluginId,
        key: field.key,
      })
      if (response.type !== "settings_state") {
        throw new Error(t("unexpectedResponse"))
      }
      setValues(response.values)
      hydrateDrafts(response.values)
      toast.success(
        t("configCleared", {
          key: resolveLocalized(field.label, locale) || field.key,
        })
      )
    } catch (cause) {
      setError(toErrorMessage(cause))
    } finally {
      setBusyKey(null)
    }
  }

  const runAction = async (action: SettingAction) => {
    setRunningAction(action.id)
    setError(null)
    try {
      const response = await toolAssets({
        type: "settings_action",
        id: pluginId,
        actionId: action.id,
      })
      if (response.type !== "settings_action_result") {
        throw new Error(t("unexpectedResponse"))
      }
      setActionOutput({ actionId: action.id, result: response.result })
      await loadSettings()
    } catch (cause) {
      setError(toErrorMessage(cause))
    } finally {
      setRunningAction(null)
    }
  }

  // 按 group 分组（保持声明顺序）
  const groups = useMemo(() => {
    const map = new Map<string, SettingField[]>()
    for (const field of spec.fields) {
      const groupName =
        resolveLocalized(field.group, locale) || t("configTitle")
      const list = map.get(groupName) ?? []
      list.push(field)
      map.set(groupName, list)
    }
    return Array.from(map.entries())
  }, [locale, spec.fields, t])

  if (loading) {
    return (
      <Card title={t("configTitle")}>
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
          {t("configLoading")}
        </p>
      </Card>
    )
  }

  return (
    <div className="space-y-3">
      {error ? (
        <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="break-all">{error}</span>
        </div>
      ) : null}

      {spec.actions.length > 0 ? (
        <Card title={t("configActionsTitle")}>
          <div className="flex flex-wrap gap-2">
            {spec.actions.map((action) => {
              const label = resolveLocalized(action.label, locale) || action.id
              const desc = resolveLocalized(action.description, locale)
              return (
                <Button
                  key={action.id}
                  size="sm"
                  variant="outline"
                  className="h-8 text-xs"
                  title={desc || undefined}
                  disabled={runningAction !== null}
                  onClick={() => void runAction(action)}
                >
                  {runningAction === action.id ? (
                    <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Play className="mr-1.5 h-3.5 w-3.5" />
                  )}
                  {runningAction === action.id
                    ? t("configActionRunning")
                    : label}
                </Button>
              )
            })}
          </div>
          {actionOutput ? (
            <div className="mt-3 rounded-md border bg-muted/30 p-3">
              <p className="mb-1 text-[11px] font-medium text-muted-foreground">
                {t("configActionResult")}
              </p>
              <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all font-mono text-xs">
                {JSON.stringify(actionOutput.result, null, 2)}
              </pre>
            </div>
          ) : null}
        </Card>
      ) : null}

      {groups.map(([groupName, fields]) => (
        <Card key={groupName} title={groupName}>
          <div className="divide-y">
            {fields.map((field) => {
              const entry = values[field.key]
              const label = resolveLocalized(field.label, locale) || field.key
              const desc = resolveLocalized(field.description, locale)
              const placeholder = resolveLocalized(field.placeholder, locale)
              const busy = busyKey === field.key
              const saved = !!entry?.saved
              const defaultVal =
                entry?.default !== undefined ? entry.default : field.default
              const draft = drafts[field.key] ?? ""

              if (field.type === "boolean") {
                const rawCurrent = saved ? entry.value : defaultVal
                const checked =
                  rawCurrent === true ||
                  rawCurrent === "true" ||
                  rawCurrent === 1
                return (
                  <div
                    key={field.key}
                    className="flex items-center gap-3 py-3 first:pt-1 last:pb-1"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-medium">{label}</p>
                      {desc ? (
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {desc}
                        </p>
                      ) : null}
                    </div>
                    <Switch
                      checked={checked}
                      disabled={busy}
                      onCheckedChange={(next) =>
                        void saveField(field, spec.script ? String(next) : next)
                      }
                    />
                  </div>
                )
              }

              if (field.type === "select") {
                const currentValue = saved
                  ? formatDisplayValue(entry.value)
                  : formatDisplayValue(defaultVal)
                return (
                  <div
                    key={field.key}
                    className="flex flex-wrap items-center gap-3 py-3 first:pt-1 last:pb-1"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-medium">{label}</p>
                      {desc ? (
                        <p className="mt-0.5 text-xs text-muted-foreground">
                          {desc}
                        </p>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1.5">
                      <select
                        aria-label={label}
                        value={currentValue}
                        disabled={busy}
                        onChange={(event) =>
                          void saveField(field, event.target.value)
                        }
                        className="h-8 rounded-md border bg-background px-2.5 text-xs"
                      >
                        {field.options.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {resolveLocalized(opt.label, locale) || opt.value}
                          </option>
                        ))}
                      </select>
                      {saved ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-8 px-2 text-xs text-muted-foreground"
                          disabled={busy}
                          onClick={() => void clearField(field)}
                        >
                          {t("configClear")}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                )
              }

              return (
                <div
                  key={field.key}
                  className="space-y-1.5 py-3 first:pt-1 last:pb-1"
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <label
                      htmlFor={`setting-${pluginId}-${field.key}`}
                      className="text-xs font-medium"
                    >
                      {label}
                    </label>
                    <span className="font-mono text-[11px] text-muted-foreground">
                      {field.key}
                    </span>
                    {field.type === "secret" && saved ? (
                      <Badge
                        variant="secondary"
                        className="h-4 gap-1 px-1.5 text-[10px]"
                      >
                        <KeyRound className="h-2.5 w-2.5" />
                        {t("configSecretSet", {
                          masked: formatDisplayValue(entry?.value) || "••••",
                        })}
                      </Badge>
                    ) : null}
                    {defaultVal !== null &&
                    defaultVal !== undefined &&
                    field.type !== "secret" ? (
                      <span className="ml-auto text-[11px] text-muted-foreground">
                        {t("configDefaultValue", {
                          value: formatDisplayValue(defaultVal),
                        })}
                      </span>
                    ) : null}
                  </div>
                  {desc ? (
                    <p className="text-xs text-muted-foreground">{desc}</p>
                  ) : null}
                  <div className="flex items-start gap-2">
                    {field.type === "textarea" || field.type === "json" ? (
                      <Textarea
                        id={`setting-${pluginId}-${field.key}`}
                        value={draft}
                        onChange={(event) =>
                          setDrafts((prev) => ({
                            ...prev,
                            [field.key]: event.target.value,
                          }))
                        }
                        placeholder={
                          placeholder || formatDisplayValue(defaultVal)
                        }
                        rows={3}
                        className="flex-1 font-mono text-xs"
                        disabled={busy}
                      />
                    ) : (
                      <Input
                        id={`setting-${pluginId}-${field.key}`}
                        type={
                          field.type === "secret"
                            ? "password"
                            : field.type === "number"
                              ? "number"
                              : "text"
                        }
                        min={field.min ?? undefined}
                        max={field.max ?? undefined}
                        value={draft}
                        onChange={(event) =>
                          setDrafts((prev) => ({
                            ...prev,
                            [field.key]: event.target.value,
                          }))
                        }
                        placeholder={
                          field.type === "secret"
                            ? placeholder || t("configSecretPlaceholder")
                            : placeholder || formatDisplayValue(defaultVal)
                        }
                        className="h-8 flex-1 font-mono text-xs"
                        disabled={busy}
                      />
                    )}
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-8 shrink-0 text-xs"
                      disabled={busy || !draft.trim()}
                      onClick={() => void saveField(field, draft)}
                    >
                      {busy ? (
                        <Loader2 className="mr-1 h-3 w-3 animate-spin" />
                      ) : (
                        <Check className="mr-1 h-3 w-3" />
                      )}
                      {t("configSave")}
                    </Button>
                    {saved ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-8 shrink-0 px-2 text-xs text-muted-foreground"
                        disabled={busy}
                        onClick={() => void clearField(field)}
                      >
                        {t("configClear")}
                      </Button>
                    ) : null}
                  </div>
                </div>
              )
            })}
          </div>
        </Card>
      ))}
    </div>
  )
}

/** 通用插件持久化存储管理器（`$BERTH_HOME/state/<id>/storage.json`）。 */
function PluginStorageCard({
  pluginId,
  initialDirectory,
  initialFiles,
}: {
  pluginId: string
  initialDirectory?: string
  initialFiles?: string[]
}) {
  const t = useTranslations("ToolsSettings")
  const [directory, setDirectory] = useState(initialDirectory ?? "")
  const [files, setFiles] = useState<string[]>(initialFiles ?? [])
  const [data, setData] = useState<Record<string, unknown>>({})
  const [mode, setMode] = useState<"table" | "json">("table")
  const [jsonText, setJsonText] = useState("{}")
  const [newKey, setNewKey] = useState("")
  const [newVal, setNewVal] = useState("")
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const loadStorage = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const response = await toolAssets({ type: "load_storage", id: pluginId })
      if (response.type !== "storage") {
        throw new Error(t("unexpectedResponse"))
      }
      setDirectory(response.directory)
      setFiles(response.files)
      setData(response.data)
      setJsonText(JSON.stringify(response.data, null, 2))
    } catch (cause) {
      setError(toErrorMessage(cause))
    } finally {
      setLoading(false)
    }
  }, [pluginId, t])

  useEffect(() => {
    void loadStorage()
  }, [loadStorage])

  const persist = async (next: Record<string, unknown>) => {
    setSaving(true)
    setError(null)
    try {
      const response = await toolAssets({
        type: "save_storage",
        id: pluginId,
        data: next,
      })
      if (response.type !== "storage") {
        throw new Error(t("unexpectedResponse"))
      }
      setDirectory(response.directory)
      setFiles(response.files)
      setData(response.data)
      setJsonText(JSON.stringify(response.data, null, 2))
      toast.success(t("storageSaved"))
    } catch (cause) {
      setError(toErrorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  const addEntry = async () => {
    const key = newKey.trim()
    if (!key) return
    await persist({ ...data, [key]: parseUserValue(newVal) })
    setNewKey("")
    setNewVal("")
  }

  const removeEntry = async (key: string) => {
    const next = { ...data }
    delete next[key]
    await persist(next)
  }

  const saveRawJson = async () => {
    let parsed: unknown
    try {
      parsed = JSON.parse(jsonText)
    } catch {
      setError(t("storageInvalidJson"))
      return
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      setError(t("storageInvalidJson"))
      return
    }
    await persist(parsed as Record<string, unknown>)
  }

  const resetStorage = async () => {
    const confirmed = await confirmDialog(t("storageResetConfirm"))
    if (!confirmed) return
    setSaving(true)
    setError(null)
    try {
      const response = await toolAssets({
        type: "reset_storage",
        id: pluginId,
      })
      if (response.type !== "storage") {
        throw new Error(t("unexpectedResponse"))
      }
      setDirectory(response.directory)
      setFiles(response.files)
      setData(response.data)
      setJsonText(JSON.stringify(response.data, null, 2))
      toast.success(t("storageResetDone"))
    } catch (cause) {
      setError(toErrorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  const entries = Object.entries(data)

  return (
    <Card
      title={t("storageTitle")}
      action={
        <div className="flex items-center gap-1">
          <Button
            size="sm"
            variant={mode === "table" ? "secondary" : "ghost"}
            className="h-7 px-2 text-xs"
            onClick={() => setMode("table")}
          >
            <Table2 className="mr-1 h-3.5 w-3.5" />
            {t("storageModeTable")}
          </Button>
          <Button
            size="sm"
            variant={mode === "json" ? "secondary" : "ghost"}
            className="h-7 px-2 text-xs"
            onClick={() => {
              setJsonText(JSON.stringify(data, null, 2))
              setMode("json")
            }}
          >
            <Code2 className="mr-1 h-3.5 w-3.5" />
            {t("storageModeJson")}
          </Button>
        </div>
      }
    >
      <div className="space-y-3">
        {directory ? (
          <div className="flex flex-wrap items-center gap-2 rounded-md bg-muted/40 px-2.5 py-2 text-xs">
            <span className="text-muted-foreground">
              {t("storageDirLabel")}:
            </span>
            <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
              {directory}
            </span>
            <Button
              size="sm"
              variant="outline"
              className="h-6 px-2 text-[11px]"
              onClick={() => void openPath(directory)}
            >
              <FolderOpen className="mr-1 h-3 w-3" />
              {t("openStateDir")}
            </Button>
          </div>
        ) : null}

        {files.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-muted-foreground">
              {t("storageFilesLabel")}:
            </span>
            {files.map((file) => (
              <Badge
                key={file}
                variant="outline"
                className="font-mono text-[11px]"
              >
                {file}
              </Badge>
            ))}
          </div>
        ) : null}

        {error ? (
          <div className="flex items-start gap-2 rounded-md border border-destructive/30 bg-destructive/5 p-2.5 text-xs text-destructive">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="break-all">{error}</span>
          </div>
        ) : null}

        {loading ? (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t("configLoading")}
          </p>
        ) : mode === "table" ? (
          <div className="space-y-3">
            {entries.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                {t("storageEmpty")}
              </p>
            ) : (
              <ul className="divide-y rounded-md border">
                {entries.map(([key, value]) => (
                  <li
                    key={key}
                    className="flex items-center gap-2 px-3 py-2 text-xs"
                  >
                    <span className="w-36 shrink-0 truncate font-mono font-medium">
                      {key}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
                      {typeof value === "string"
                        ? value
                        : JSON.stringify(value)}
                    </span>
                    <Button
                      size="icon"
                      variant="ghost"
                      className="h-6 w-6 shrink-0 text-muted-foreground hover:text-destructive"
                      disabled={saving}
                      onClick={() => void removeEntry(key)}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </li>
                ))}
              </ul>
            )}

            <div className="flex flex-col gap-2 sm:flex-row">
              <Input
                value={newKey}
                onChange={(event) => setNewKey(event.target.value)}
                placeholder={t("storageKeyPlaceholder")}
                className="h-8 font-mono text-xs sm:w-44"
                disabled={saving}
              />
              <Input
                value={newVal}
                onChange={(event) => setNewVal(event.target.value)}
                placeholder={t("storageValuePlaceholder")}
                className="h-8 flex-1 font-mono text-xs"
                disabled={saving}
              />
              <Button
                size="sm"
                variant="outline"
                className="h-8 shrink-0 text-xs"
                disabled={saving || !newKey.trim()}
                onClick={() => void addEntry()}
              >
                <Plus className="mr-1 h-3.5 w-3.5" />
                {t("storageAdd")}
              </Button>
            </div>
          </div>
        ) : (
          <div className="space-y-2">
            <Textarea
              value={jsonText}
              onChange={(event) => setJsonText(event.target.value)}
              rows={8}
              className="font-mono text-xs"
              disabled={saving}
            />
            <div className="flex justify-end gap-2">
              <Button
                size="sm"
                className="h-7 text-xs"
                disabled={saving}
                onClick={() => void saveRawJson()}
              >
                {saving ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Save className="mr-1.5 h-3.5 w-3.5" />
                )}
                {t("storageSave")}
              </Button>
            </div>
          </div>
        )}

        {entries.length > 0 ? (
          <div className="flex justify-end border-t pt-2">
            <Button
              size="sm"
              variant="ghost"
              className="h-7 text-xs text-muted-foreground hover:text-destructive"
              disabled={saving}
              onClick={() => void resetStorage()}
            >
              <RotateCcw className="mr-1.5 h-3.5 w-3.5" />
              {t("storageReset")}
            </Button>
          </div>
        ) : null}
      </div>
    </Card>
  )
}

/** 插件配置标签页：整合程序状态、声明式配置、自定义设置页与通用 storage 管理。 */
export function PluginConfigTab({ detail }: { detail: ToolAssetDetail }) {
  const t = useTranslations("ToolsSettings")
  const locale = useLocale()
  const spec = detail.settings
  const pluginId = detail.summary.id
  const hasProgram = detail.summary.contributes.includes("install")

  const customPageHost = useMemo<PageHost | null>(() => {
    if (!spec?.page) return null
    return {
      plugin: pluginId,
      permissions: detail.summary.permissions ?? [],
      locale,
      context: {
        kind: "view",
        id: "settings",
        params: {},
      },
      root: null,
      project: null,
    }
  }, [detail.summary.permissions, locale, pluginId, spec?.page])

  const hasStructuredConfig =
    !!spec?.page ||
    (spec?.fields.length ?? 0) > 0 ||
    (spec?.actions.length ?? 0) > 0

  return (
    <div className="space-y-4">
      {hasProgram ? <InstallStatus key={pluginId} toolId={pluginId} /> : null}

      {spec?.page && customPageHost ? (
        <Card title={t("configCustomPageTitle")}>
          <div className="h-[420px] overflow-hidden rounded-md border">
            <Suspense
              fallback={
                <div className="flex h-full items-center justify-center text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin" />
                </div>
              }
            >
              <PluginPageFrame
                page={spec.page}
                host={customPageHost}
                title={detail.summary.name}
              />
            </Suspense>
          </div>
        </Card>
      ) : null}

      {spec && (spec.fields.length > 0 || spec.actions.length > 0) ? (
        <DeclarativeSettingsSection pluginId={pluginId} spec={spec} />
      ) : null}

      {!hasStructuredConfig && !hasProgram ? (
        <p className="rounded-md border border-dashed px-3 py-2.5 text-xs text-muted-foreground">
          {t("configEmpty")}
        </p>
      ) : null}

      <PluginStorageCard
        pluginId={pluginId}
        initialDirectory={detail.stateDirectory}
        initialFiles={detail.stateFiles}
      />
    </div>
  )
}
