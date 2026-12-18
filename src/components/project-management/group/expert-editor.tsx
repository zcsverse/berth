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
  Cloud,
  CloudDownload,
  CloudUpload,
  Loader2,
  Plus,
  Trash2,
  UserCog,
} from "lucide-react"
import { useTranslations } from "next-intl"
import { create } from "zustand"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { toErrorMessage } from "@/lib/app-error"
import { toast } from "@/lib/notify"
import { confirmDialog } from "@/lib/platform"
import { runtimeBridgeOperation } from "@/lib/runtime-bridge"
import type { HubAssetKind } from "@/lib/transport"
import { useSharedHubAssets, type HubAssetSyncState } from "@/lib/hub-assets"
import { cn } from "@/lib/utils"
import { ExpertAvatarPicker } from "./expert-avatar"
import { ExpertRuntimePanel } from "./expert-settings"
import { useGlobalExpertRuntimes } from "./group-experts"

// 首屏不带入 streamdown / parse5：仅在打开技能详情时按需加载 markdown 渲染器。
const LazyMessageResponse = lazy(() =>
  import("@/components/ai-elements/message").then((m) => ({
    default: m.MessageResponse,
  }))
)

/** `experts/<id>.json` 的字段，与宿主读专家（`berth-plugin-api` agent.rs）一致。 */
interface Expert {
  name: string
  prompt: string
  skills: string[]
  mcp: string[]
  plugins: string[]
  /** 界面头像，宿主不解释（见 `expert-avatar.tsx`）。 */
  avatar?: unknown
}

/** 宿主校验出的不合规引用（`experts::issues`），`code` 对应 `issues.*` 文案。 */
interface AssetIssue {
  kind: string
  id: string
  code:
    | "no-name"
    | "invalid-id"
    | "missing"
    | "escapes"
    | "reserved-key"
    | "invalid-key"
    | "not-array"
    | "bad-mcp"
}

export interface ExpertEntry {
  id: string
  expert: Expert
  /** `prompts/<prompt>.md` 的正文；没有提示词文件时为 null */
  promptText: string | null
  modified: number | null
  error: string | null
  issues: AssetIssue[]
}

interface Catalog {
  home: string
  experts: ExpertEntry[]
  skills: { id: string; description: string | null }[]
  mcp: string[]
  plugins: string[]
  /** 目录里有但 id 不合规的资产：启动会被拒，不能勾选 */
  invalid: Record<AssetKind, string[]>
}

/** 页面上正在编辑的一份：专家字段 + 提示词正文，一起保存。 */
interface Draft {
  expert: Expert
  promptText: string
}

type AssetKind = "skills" | "mcp" | "plugins"

/** 随 Hub 同步的资产类型（插件各设备自己装，不同步）。 */
const HUB_KIND: Partial<Record<AssetKind, HubAssetKind>> = {
  skills: "skill",
  mcp: "mcp",
}
const ASSET_KINDS: AssetKind[] = ["skills", "mcp", "plugins"]

/** 一条专家记忆：Agent 能读到的就是这些。`seed` 是预置的，只读。 */
interface MemoryEntry {
  name: string
  source: "seed" | "learned"
  description: string
  body: string
}

async function call<T>(
  method: string,
  params: Record<string, unknown> = {},
  device = 0
) {
  const response = await runtimeBridgeOperation<T>({ method, params, device })
  if (!response.ok) throw new Error(response.error.message)
  return response.result
}

function draftOf(entry: ExpertEntry): Draft {
  return {
    expert: structuredClone(entry.expert),
    promptText: entry.promptText ?? "",
  }
}

/** 一台设备的专家目录。 */
interface DeviceCatalog {
  catalog: Catalog | null
  loading: boolean
  error: string | null
}

const EMPTY_CATALOG: DeviceCatalog = {
  catalog: null,
  loading: false,
  error: null,
}

/**
 * 专家目录（`expert.catalog`，来自那台设备的 `$BERTH_HOME/experts/` 与资产目录），设备 id → 目录（本机为 0）。
 * 对方项目的群组用对方的专家；侧栏专家页编辑的是本机的。
 * 只在首次使用和本页的新建 / 保存 / 删除后重读；在别处（文件、CLI）改了专家要等下次重读。
 */
export const useExpertCatalog = create<{
  byDevice: Record<number, DeviceCatalog>
  reload: (device: number) => Promise<void>
}>((set) => ({
  byDevice: {},
  reload: async (device) => {
    const update = (patch: Partial<DeviceCatalog>) =>
      set((state) => ({
        byDevice: {
          ...state.byDevice,
          [device]: {
            ...(state.byDevice[device] ?? EMPTY_CATALOG),
            ...patch,
          },
        },
      }))
    update({ loading: true, error: null })
    try {
      update({
        catalog: await call<Catalog>("expert.catalog", {}, device),
        loading: false,
      })
    } catch (cause) {
      update({ error: toErrorMessage(cause), loading: false })
    }
  },
}))

/** 这台设备的专家目录（本机为 0，对方项目用 `deviceOf(folderId)`）；还没读过时读一次。 */
export function useExperts(device: number) {
  const state = useExpertCatalog(
    (store) => store.byDevice[device] ?? EMPTY_CATALOG
  )
  const reloadOn = useExpertCatalog((store) => store.reload)
  const reload = useCallback(() => reloadOn(device), [reloadOn, device])
  useEffect(() => {
    const store = useExpertCatalog.getState()
    const current = store.byDevice[device]
    if (!current?.catalog && !current?.loading) void store.reload(device)
  }, [device])
  return { ...state, reload }
}

/** 新建专家（id 即文件名，名字先同 id）；成功返回 id。 */
export async function createExpert(id: string) {
  await call("expert.create", { id, name: id })
  await useExpertCatalog.getState().reload(0)
  return id
}

/** 侧栏顶栏「新建专家」：输入 id 回车即建；接入 Hub 时可直接按需选用组网共享专家。 */
export function ExpertCreateForm({
  onCreated,
}: {
  onCreated: (id: string) => void
}) {
  const t = useTranslations("ExpertsSettings")
  const tHub = useTranslations("HubSync")
  const [newId, setNewId] = useState("")
  const [applyingId, setApplyingId] = useState<string | null>(null)
  const { hubConfigured, hubOnlyExperts, applyAsset } = useSharedHubAssets()

  const applyFromHub = async (id: string) => {
    if (applyingId) return
    setApplyingId(id)
    try {
      await applyAsset({ assetKind: "expert", id, includeSkills: true })
      await useExpertCatalog.getState().reload(0)
      onCreated(id)
    } catch (cause) {
      toast.error(toErrorMessage(cause))
    } finally {
      setApplyingId(null)
    }
  }

  return (
    <div className="space-y-2">
      <form
        className="flex gap-2"
        onSubmit={(event) => {
          event.preventDefault()
          const id = newId.trim()
          if (!id) return
          createExpert(id)
            .then((created) => {
              setNewId("")
              onCreated(created)
            })
            .catch((cause: unknown) => toast.error(toErrorMessage(cause)))
        }}
      >
        <Input
          autoFocus
          className="h-8"
          value={newId}
          placeholder={t("newIdPlaceholder")}
          onChange={(event) => setNewId(event.target.value)}
        />
        <Button
          size="sm"
          variant="outline"
          type="submit"
          disabled={!newId.trim()}
        >
          <Plus className="mr-1.5 h-3.5 w-3.5" />
          {t("create")}
        </Button>
      </form>
      {hubConfigured && hubOnlyExperts.length > 0 ? (
        <div className="space-y-1 border-t pt-2">
          <div className="flex items-center gap-1 px-1 text-[11px] font-medium text-muted-foreground">
            <Cloud className="h-3 w-3" />
            {tHub("fromHub")}
          </div>
          <ul className="max-h-44 space-y-0.5 overflow-auto">
            {hubOnlyExperts.map((header) => (
              <li key={header.id}>
                <button
                  type="button"
                  disabled={applyingId !== null}
                  onClick={() => void applyFromHub(header.id)}
                  className="flex w-full items-center gap-2 rounded-md px-2 py-1 text-left text-xs hover:bg-accent disabled:opacity-50"
                >
                  {applyingId === header.id ? (
                    <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
                  ) : (
                    <CloudDownload className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                  )}
                  <span className="min-w-0 flex-1 truncate font-medium">
                    {header.meta?.name || header.id}
                  </span>
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                    {header.id}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

/**
 * 一个专家的编辑器（首页，侧栏专家页选中时显示）：提示词在页内直接编辑；资产左边勾选、右边看详情，
 * 并标出被几个专家用着，方便清理；另有专家记忆。
 */
export function ExpertEditor({
  id,
  onDeleted,
}: {
  id: string
  onDeleted: () => void
}) {
  const t = useTranslations("ExpertsSettings")
  const tHub = useTranslations("HubSync")
  // 侧栏专家页编辑本机的专家。
  const { catalog, loading, error, reload } = useExperts(0)
  const { entries: runtimeEntries, reload: reloadRuntimes } =
    useGlobalExpertRuntimes()
  const runtimeEntry = runtimeEntries.find((entry) => entry.id === id) ?? null
  const {
    hubConfigured,
    canWrite: canWriteHub,
    expertSyncMap,
    promptSyncMap,
    skillSyncMap,
    mcpSyncMap,
    sharedPrompts,
    hubOnlySkills,
    hubOnlyMcp,
    applyAsset,
    publishAsset,
    reloadLocal,
  } = useSharedHubAssets()
  const [draft, setDraft] = useState<Draft | null>(null)
  const [kind, setKind] = useState<AssetKind | "memory">("skills")
  const [saving, setSaving] = useState(false)
  const [syncingKey, setSyncingKey] = useState<string | null>(null)

  const selected = catalog?.experts.find((entry) => entry.id === id)
  // 切换专家或重新加载后，草稿回到磁盘内容。
  useEffect(() => {
    setDraft(selected ? draftOf(selected) : null)
  }, [selected])

  const usage = useMemo(() => {
    const counts: Record<AssetKind, Map<string, number>> = {
      skills: new Map(),
      mcp: new Map(),
      plugins: new Map(),
    }
    for (const entry of catalog?.experts ?? [])
      for (const assetKind of ASSET_KINDS)
        for (const item of entry.expert[assetKind])
          counts[assetKind].set(item, (counts[assetKind].get(item) ?? 0) + 1)
    return counts
  }, [catalog])

  const promptChanged =
    !!selected && !!draft && draft.promptText !== (selected.promptText ?? "")
  const dirty =
    !!selected &&
    !!draft &&
    (promptChanged ||
      JSON.stringify(draft.expert) !== JSON.stringify(selected.expert))

  const save = async () => {
    if (!selected || !draft) return
    setSaving(true)
    try {
      await call("expert.save", {
        id: selected.id,
        expert: draft.expert,
        // 只在改过时写提示词文件，没改不碰（可能被别的专家共用）。
        promptText: promptChanged ? draft.promptText : null,
        modified: selected.modified,
      })
      await reload()
      await reloadLocal()
      // 接入 Hub 且在线时静默同步专家与修改过的提示词，保持全网 hash 最新。
      if (canWriteHub) {
        const promptId = draft.expert.prompt || selected.id
        void publishAsset({
          assetKind: "expert",
          id: selected.id,
          includeSkills: false,
        }).catch(() => {})
        if (promptChanged && promptId) {
          void publishAsset({
            assetKind: "prompt",
            id: promptId,
            includeSkills: false,
          }).catch(() => {})
        }
      }
    } catch (cause) {
      toast.error(toErrorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  const remove = async () => {
    if (
      !selected ||
      !(await confirmDialog(t("deleteConfirm", { id: selected.id })))
    )
      return
    try {
      await call("expert.delete", { id: selected.id })
      onDeleted()
      await reload()
      await reloadLocal()
    } catch (cause) {
      toast.error(toErrorMessage(cause))
    }
  }

  const expertSyncState = selected
    ? (expertSyncMap.get(selected.id)?.state ?? "local_only")
    : "local_only"
  const activePromptId = draft?.expert.prompt || selected?.id || ""
  const promptSyncState = activePromptId
    ? (promptSyncMap.get(activePromptId)?.state ?? "local_only")
    : "local_only"

  const pullExpertFromHub = async () => {
    if (!selected || syncingKey) return
    setSyncingKey(`pull:expert:${selected.id}`)
    try {
      await applyAsset({
        assetKind: "expert",
        id: selected.id,
        includeSkills: false,
      })
      await reload()
    } catch (cause) {
      toast.error(toErrorMessage(cause))
    } finally {
      setSyncingKey(null)
    }
  }

  const pushExpertToHub = async () => {
    if (!selected || !canWriteHub || syncingKey) return
    setSyncingKey(`push:expert:${selected.id}`)
    try {
      if (dirty) await save()
      const res = await publishAsset({
        assetKind: "expert",
        id: selected.id,
        includeSkills: false,
      })
      if (res.writeResult.status === "conflict") {
        toast.error(
          tHub("conflict", { rev: res.writeResult.conflict.current_rev })
        )
      }
    } catch (cause) {
      toast.error(toErrorMessage(cause))
    } finally {
      setSyncingKey(null)
    }
  }

  const pullPromptFromHub = async (promptId: string) => {
    if (!promptId || syncingKey) return
    setSyncingKey(`pull:prompt:${promptId}`)
    try {
      await applyAsset({
        assetKind: "prompt",
        id: promptId,
        includeSkills: false,
      })
      await reload()
      if (draft && promptId !== (draft.expert.prompt || selected?.id)) {
        setDraft({ ...draft, expert: { ...draft.expert, prompt: promptId } })
      }
    } catch (cause) {
      toast.error(toErrorMessage(cause))
    } finally {
      setSyncingKey(null)
    }
  }

  const pushPromptToHub = async (promptId: string) => {
    if (!promptId || !canWriteHub || syncingKey) return
    setSyncingKey(`push:prompt:${promptId}`)
    try {
      const res = await publishAsset({
        assetKind: "prompt",
        id: promptId,
        includeSkills: false,
      })
      if (res.writeResult.status === "conflict") {
        toast.error(
          tHub("conflict", { rev: res.writeResult.conflict.current_rev })
        )
      }
    } catch (cause) {
      toast.error(toErrorMessage(cause))
    } finally {
      setSyncingKey(null)
    }
  }

  const pullAssetFromHub = useCallback(
    async (assetKind: HubAssetKind, assetId: string) => {
      setSyncingKey(`pull:${assetKind}:${assetId}`)
      try {
        await applyAsset({
          assetKind,
          id: assetId,
          includeSkills: false,
        })
        await reload()
        return true
      } catch (cause) {
        toast.error(toErrorMessage(cause))
        return false
      } finally {
        setSyncingKey(null)
      }
    },
    [applyAsset, reload]
  )

  const pushAssetToHub = useCallback(
    async (assetKind: HubAssetKind, assetId: string) => {
      if (!canWriteHub) return
      setSyncingKey(`push:${assetKind}:${assetId}`)
      try {
        const res = await publishAsset({
          assetKind,
          id: assetId,
          includeSkills: false,
        })
        if (res.writeResult.status === "conflict") {
          toast.error(
            tHub("conflict", { rev: res.writeResult.conflict.current_rev })
          )
        }
      } catch (cause) {
        toast.error(toErrorMessage(cause))
      } finally {
        setSyncingKey(null)
      }
    },
    [canWriteHub, publishAsset, tHub]
  )

  // 本机候选之外，补上只在 Hub 上的（勾选时先拉下来）。
  const skillCandidates = useMemo(() => {
    const localSkills = catalog?.skills ?? []
    if (!hubConfigured || hubOnlySkills.length === 0) return localSkills
    const seen = new Set(localSkills.map((s) => s.id))
    return [
      ...localSkills,
      ...hubOnlySkills
        .filter((h) => !seen.has(h.id))
        .map((h) => ({
          id: h.id,
          description: h.meta?.description ?? null,
        })),
    ]
  }, [catalog?.skills, hubConfigured, hubOnlySkills])
  const mcpCandidates = useMemo(() => {
    const local = (catalog?.mcp ?? []).map((id) => ({ id, description: null }))
    if (!hubConfigured) return local
    const seen = new Set(local.map((m) => m.id))
    return [
      ...local,
      ...hubOnlyMcp
        .filter((h) => !seen.has(h.id))
        .map((h) => ({ id: h.id, description: null })),
    ]
  }, [catalog?.mcp, hubConfigured, hubOnlyMcp])

  const sharedWith = selected
    ? (catalog?.experts.filter(
        (entry) =>
          entry.id !== selected.id &&
          !!selected.expert.prompt &&
          entry.expert.prompt === selected.expert.prompt
      ) ?? [])
    : []

  return (
    <div
      data-expert-editor={id}
      className="flex h-full min-h-0 flex-col bg-background ws-transparent-bg"
    >
      <header className="flex shrink-0 items-center gap-2 border-b px-4 py-2">
        <UserCog className="h-4 w-4 shrink-0" />
        <h2 className="min-w-0 truncate text-sm font-semibold">
          {selected?.expert.name || id}
        </h2>
        <span className="truncate font-mono text-xs text-muted-foreground">
          {catalog ? `${catalog.home}/experts/${id}.json` : null}
        </span>
      </header>

      {error ? (
        <div className="flex items-center gap-2 border-b bg-destructive/5 px-4 py-2 text-xs text-destructive">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          {error}
        </div>
      ) : null}

      <main className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-auto p-4 text-sm">
        {selected && draft && catalog ? (
          <>
            {selected.error ? (
              <p className="rounded-md border border-destructive/30 px-3 py-2 text-xs text-destructive">
                {t("invalid", { error: selected.error })}
              </p>
            ) : null}
            {selected.issues.length > 0 ? (
              <ul className="space-y-0.5 rounded-md border border-destructive/30 px-3 py-2 text-xs text-destructive">
                {selected.issues.map((issue) => (
                  <li key={`${issue.kind}/${issue.id}`}>
                    <span className="font-mono">
                      {issue.id ? `${issue.kind}/${issue.id}` : issue.kind}
                    </span>
                    {" · "}
                    {t(`issues.${issue.code}`)}
                  </li>
                ))}
              </ul>
            ) : null}
            <ExpertRuntimePanel
              expertId={id}
              entry={runtimeEntry}
              onSaved={() => {
                void reloadRuntimes()
              }}
            />
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                onClick={() => void save()}
                disabled={!dirty || saving}
              >
                {saving ? (
                  <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
                ) : null}
                {t("save")}
              </Button>
              {canWriteHub && expertSyncState === "local_only" ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={syncingKey !== null}
                  onClick={() => void pushExpertToHub()}
                >
                  <CloudUpload className="mr-1.5 h-3.5 w-3.5" />
                  {tHub("pushToHub")}
                </Button>
              ) : null}
              {hubConfigured && expertSyncState === "diff" ? (
                <div className="flex items-center gap-1.5 rounded-md border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-xs text-amber-700 dark:text-amber-400">
                  <span>{tHub("diffWithHub")}</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-1.5 text-xs"
                    disabled={syncingKey !== null}
                    onClick={() => void pullExpertFromHub()}
                  >
                    <CloudDownload className="mr-1 h-3 w-3" />
                    {tHub("pullFromHub")}
                  </Button>
                  {canWriteHub ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-6 px-1.5 text-xs"
                      disabled={syncingKey !== null}
                      onClick={() => void pushExpertToHub()}
                    >
                      <CloudUpload className="mr-1 h-3 w-3" />
                      {tHub("pushToHub")}
                    </Button>
                  ) : null}
                </div>
              ) : null}
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDraft(draftOf(selected))}
                disabled={!dirty}
              >
                {t("revert")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto text-destructive"
                onClick={() => void remove()}
              >
                <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                {t("delete")}
              </Button>
            </div>

            <div className="space-y-1">
              <span className="text-xs text-muted-foreground">{t("name")}</span>
              <div className="flex items-center gap-2">
                <ExpertAvatarPicker
                  value={draft.expert.avatar}
                  name={draft.expert.name || selected.id}
                  onChange={(avatar) =>
                    setDraft({ ...draft, expert: { ...draft.expert, avatar } })
                  }
                />
                <Input
                  aria-label={t("name")}
                  value={draft.expert.name}
                  onChange={(event) =>
                    setDraft({
                      ...draft,
                      expert: { ...draft.expert, name: event.target.value },
                    })
                  }
                />
              </div>
            </div>

            {/* 提示词通常很长，默认折叠；切换专家时重新折叠。 */}
            <details key={selected.id} className="group space-y-2">
              <summary className="flex cursor-pointer items-baseline gap-2 text-xs text-muted-foreground">
                {t("prompt")}
                <span className="font-mono">prompts/{activePromptId}.md</span>
                {hubConfigured && promptSyncState === "diff" ? (
                  <span className="text-amber-600 dark:text-amber-400">
                    · {tHub("diffWithHub")}
                  </span>
                ) : null}
                {sharedWith.length > 0 ? (
                  <span className="text-amber-600 dark:text-amber-500">
                    {t("promptShared", {
                      names: sharedWith
                        .map((entry) => entry.expert.name || entry.id)
                        .join("、"),
                    })}
                  </span>
                ) : null}
              </summary>
              {hubConfigured &&
              (sharedPrompts.length > 0 || promptSyncState === "diff") ? (
                <div className="flex flex-wrap items-center gap-2">
                  {sharedPrompts.length > 0 ? (
                    <select
                      aria-label={tHub("pickHubPrompt")}
                      value=""
                      disabled={syncingKey !== null}
                      onChange={(event) => {
                        const chosen = event.target.value
                        if (chosen) void pullPromptFromHub(chosen)
                      }}
                      className="h-7 rounded-md border border-input bg-background px-2 text-xs text-foreground"
                    >
                      <option value="">{tHub("pickHubPrompt")}…</option>
                      {sharedPrompts.map((header) => {
                        const st = promptSyncMap.get(header.id)?.state
                        const tag =
                          st === "diff"
                            ? ` (${tHub("diffWithHub")})`
                            : st === "hub_only"
                              ? " (Hub)"
                              : ""
                        return (
                          <option key={header.id} value={header.id}>
                            {header.id}
                            {tag}
                          </option>
                        )
                      })}
                    </select>
                  ) : null}
                  {promptSyncState === "diff" ? (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-7 px-2 text-xs"
                        disabled={syncingKey !== null}
                        onClick={() => void pullPromptFromHub(activePromptId)}
                      >
                        <CloudDownload className="mr-1 h-3 w-3" />
                        {tHub("pullFromHub")}
                      </Button>
                      {canWriteHub ? (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-xs"
                          disabled={syncingKey !== null}
                          onClick={() => void pushPromptToHub(activePromptId)}
                        >
                          <CloudUpload className="mr-1 h-3 w-3" />
                          {tHub("pushToHub")}
                        </Button>
                      ) : null}
                    </>
                  ) : null}
                </div>
              ) : null}
              <Textarea
                className="min-h-48 font-mono text-xs"
                value={draft.promptText}
                placeholder={t("promptPlaceholder")}
                onChange={(event) =>
                  setDraft({ ...draft, promptText: event.target.value })
                }
              />
            </details>

            <section className="flex min-h-[28rem] flex-col rounded-lg border">
              <div className="flex shrink-0 gap-1 border-b p-1">
                {ASSET_KINDS.map((assetKind) => (
                  <button
                    key={assetKind}
                    type="button"
                    onClick={() => setKind(assetKind)}
                    className={cn(
                      "rounded-md px-3 py-1 text-sm hover:bg-accent",
                      kind === assetKind && "bg-muted font-medium"
                    )}
                  >
                    {t(`kinds.${assetKind}`)}
                    <span className="ml-1.5 text-xs text-muted-foreground">
                      {draft.expert[assetKind].length}
                    </span>
                  </button>
                ))}
                <button
                  type="button"
                  onClick={() => setKind("memory")}
                  className={cn(
                    "rounded-md px-3 py-1 text-sm hover:bg-accent",
                    kind === "memory" && "bg-muted font-medium"
                  )}
                >
                  {t("memory.title")}
                </button>
              </div>
              {kind === "memory" ? (
                <ExpertMemory key={selected.id} expertId={selected.id} />
              ) : (
                <AssetPicker
                  key={kind}
                  kind={kind}
                  selected={draft.expert[kind]}
                  candidates={
                    kind === "skills"
                      ? skillCandidates
                      : kind === "mcp"
                        ? mcpCandidates
                        : catalog[kind].map((id) => ({ id, description: null }))
                  }
                  invalid={catalog.invalid[kind]}
                  usage={usage[kind]}
                  syncStateOf={
                    hubConfigured && HUB_KIND[kind]
                      ? (id) =>
                          (kind === "mcp" ? mcpSyncMap : skillSyncMap).get(id)
                            ?.state ?? "local_only"
                      : undefined
                  }
                  canWriteHub={canWriteHub}
                  syncingKey={syncingKey}
                  onPull={pullAssetFromHub}
                  onPush={pushAssetToHub}
                  onChange={(items) =>
                    setDraft({
                      ...draft,
                      expert: { ...draft.expert, [kind]: items },
                    })
                  }
                />
              )}
            </section>
          </>
        ) : loading ? (
          <p className="flex items-center gap-2 text-xs text-muted-foreground">
            <Loader2 className="h-3.5 w-3.5 animate-spin" />
            {t("loading")}
          </p>
        ) : (
          <p className="text-muted-foreground">{t("select")}</p>
        )}
      </main>
    </div>
  )
}

/**
 * 专家记忆：列表就是 Agent 能读到的全部，选中一条在右边直接改。保存即生效（下次启动进索引），
 * 不跟专家表一起保存。跨项目共用；项目相关的内容放知识库，不放这里。
 */
function ExpertMemory({ expertId }: { expertId: string }) {
  const t = useTranslations("ExpertsSettings.memory")
  const [entries, setEntries] = useState<MemoryEntry[] | null>(null)
  // null = 没选；name 为空 = 正在新建。
  const [editing, setEditing] = useState<MemoryEntry | null>(null)
  const [isNew, setIsNew] = useState(false)
  const [saving, setSaving] = useState(false)

  const load = useCallback(async () => {
    const next = await call<MemoryEntry[]>("expert.memoryList", {
      id: expertId,
    })
    setEntries(next)
    return next
  }, [expertId])

  useEffect(() => {
    void load().catch((cause: unknown) => toast.error(toErrorMessage(cause)))
  }, [load])

  const readonly = editing?.source === "seed"

  const save = async () => {
    if (!editing) return
    setSaving(true)
    try {
      await call("expert.memorySave", {
        id: expertId,
        name: editing.name.trim(),
        description: editing.description,
        body: editing.body,
      })
      const next = await load()
      setEditing(next.find((item) => item.name === editing.name.trim()) ?? null)
      setIsNew(false)
    } catch (cause) {
      toast.error(toErrorMessage(cause))
    } finally {
      setSaving(false)
    }
  }

  const remove = async () => {
    if (
      !editing ||
      !(await confirmDialog(t("deleteConfirm", { name: editing.name })))
    )
      return
    try {
      await call("expert.memoryDelete", { id: expertId, name: editing.name })
      await load()
      setEditing(null)
    } catch (cause) {
      toast.error(toErrorMessage(cause))
    }
  }

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(14rem,18rem)_minmax(0,1fr)]">
      <div className="flex min-h-0 flex-col border-r">
        <div className="shrink-0 p-2">
          <Button
            size="sm"
            variant="outline"
            className="h-8 w-full"
            onClick={() => {
              setEditing({
                name: "",
                source: "learned",
                description: "",
                body: "",
              })
              setIsNew(true)
            }}
          >
            <Plus className="mr-1.5 h-3.5 w-3.5" />
            {t("create")}
          </Button>
        </div>
        <ul className="min-h-0 flex-1 overflow-auto px-1 pb-2">
          {entries?.map((entry) => (
            <li key={entry.name}>
              <button
                type="button"
                onClick={() => {
                  setEditing(entry)
                  setIsNew(false)
                }}
                className={cn(
                  "w-full rounded-md px-2 py-1 text-left hover:bg-accent",
                  !isNew && editing?.name === entry.name && "bg-muted"
                )}
              >
                <span className="block truncate font-mono text-xs">
                  {entry.name}
                  {entry.source === "seed" ? (
                    <span className="ml-1.5 font-sans text-[11px] text-muted-foreground">
                      {t("seed")}
                    </span>
                  ) : null}
                </span>
                <span className="block truncate text-[11px] text-muted-foreground">
                  {entry.description}
                </span>
              </button>
            </li>
          ))}
          {entries?.length === 0 ? (
            <li className="px-2 py-1 text-xs text-muted-foreground">
              {t("empty")}
            </li>
          ) : null}
        </ul>
      </div>
      {editing ? (
        <div className="flex min-h-0 min-w-0 flex-col gap-3 overflow-auto p-4">
          <label className="block space-y-1">
            <span className="text-xs text-muted-foreground">{t("name")}</span>
            <Input
              className="font-mono"
              value={editing.name}
              disabled={!isNew}
              placeholder={t("namePlaceholder")}
              onChange={(event) =>
                setEditing({ ...editing, name: event.target.value })
              }
            />
          </label>
          <label className="block space-y-1">
            <span className="text-xs text-muted-foreground">
              {t("description")}
            </span>
            <Input
              value={editing.description}
              disabled={readonly}
              placeholder={t("descriptionPlaceholder")}
              onChange={(event) =>
                setEditing({ ...editing, description: event.target.value })
              }
            />
          </label>
          <label className="block flex-1 space-y-1">
            <span className="text-xs text-muted-foreground">{t("body")}</span>
            <Textarea
              className="min-h-48 font-mono text-xs"
              value={editing.body}
              disabled={readonly}
              onChange={(event) =>
                setEditing({ ...editing, body: event.target.value })
              }
            />
          </label>
          <div className="flex items-center gap-2">
            {readonly ? (
              <>
                <Button
                  size="sm"
                  onClick={() => setEditing({ ...editing, source: "learned" })}
                >
                  {t("override")}
                </Button>
                <span className="text-xs text-muted-foreground">
                  {t("seedHint")}
                </span>
              </>
            ) : (
              <>
                <Button size="sm" onClick={() => void save()} disabled={saving}>
                  {t("save")}
                </Button>
                {!isNew &&
                entries?.find((item) => item.name === editing.name)?.source ===
                  "learned" ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="ml-auto text-destructive"
                    onClick={() => void remove()}
                  >
                    <Trash2 className="mr-1.5 h-3.5 w-3.5" />
                    {t("delete")}
                  </Button>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : (
        <p className="p-4 text-xs text-muted-foreground">{t("hint")}</p>
      )}
    </div>
  )
}

/**
 * 一类资产：左边只列名字，勾选即加入 / 移除（已选的排在前面）；点名字在右边看完整说明。
 * 列表里找不到的已选项（本机没有）划线标出，照样能保存，启动时跳过。
 */
function AssetPicker({
  kind,
  selected,
  candidates,
  invalid,
  usage,
  syncStateOf,
  canWriteHub = false,
  syncingKey = null,
  onPull,
  onPush,
  onChange,
}: {
  kind: AssetKind
  selected: string[]
  candidates: { id: string; description: string | null }[]
  invalid: string[]
  usage: Map<string, number>
  syncStateOf?: (id: string) => HubAssetSyncState
  canWriteHub?: boolean
  syncingKey?: string | null
  onPull?: (kind: HubAssetKind, id: string) => Promise<boolean>
  onPush?: (kind: HubAssetKind, id: string) => Promise<void>
  onChange: (items: string[]) => void
}) {
  const t = useTranslations("ExpertsSettings")
  const tHub = useTranslations("HubSync")
  const [query, setQuery] = useState("")
  const [focused, setFocused] = useState<string | null>(selected[0] ?? null)
  const [reloadTick, setReloadTick] = useState(0)
  const needle = query.trim().toLowerCase()
  const hubKind = syncStateOf ? HUB_KIND[kind] : undefined
  const pullKey = (id: string) => `pull:${hubKind}:${id}`
  const pull =
    hubKind && onPull ? (id: string) => onPull(hubKind, id) : undefined
  const push =
    hubKind && onPush ? (id: string) => onPush(hubKind, id) : undefined
  const known = new Set(candidates.map((item) => item.id))
  const rows = [
    ...selected
      .filter((id) => !known.has(id))
      .map((id) => ({ id, description: null })),
    ...candidates,
  ]
    .filter(
      (item) =>
        !needle ||
        item.id.toLowerCase().includes(needle) ||
        item.description?.toLowerCase().includes(needle)
    )
    .sort(
      (a, b) =>
        Number(selected.includes(b.id)) - Number(selected.includes(a.id))
    )

  const toggle = (id: string) => {
    if (selected.includes(id)) {
      onChange(selected.filter((item) => item !== id))
      return
    }
    const st = syncStateOf?.(id)
    if (st === "hub_only" && pull) {
      void pull(id).then((ok) => {
        if (ok) {
          onChange([...selected, id])
          setReloadTick((n) => n + 1)
        }
      })
      return
    }
    onChange([...selected, id])
  }

  const focusedCandidate = focused
    ? (candidates.find((c) => c.id === focused) ?? null)
    : null
  const focusedSyncState = focused ? syncStateOf?.(focused) : undefined

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(14rem,18rem)_minmax(0,1fr)]">
      <div className="flex min-h-0 flex-col border-r">
        <div className="shrink-0 p-2">
          <Input
            className="h-8"
            value={query}
            placeholder={t("search", { count: candidates.length })}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <ul className="min-h-0 flex-1 overflow-auto px-1 pb-2">
          {rows.map((item) => {
            const missing = !known.has(item.id)
            const unsafe = invalid.includes(item.id)
            const count = usage.get(item.id) ?? 0
            const syncState = syncStateOf?.(item.id)
            return (
              <li
                key={item.id}
                className={cn(
                  "flex items-center gap-2 rounded-md px-2 py-1 hover:bg-accent",
                  focused === item.id && "bg-muted"
                )}
              >
                <Checkbox
                  checked={selected.includes(item.id)}
                  disabled={
                    (unsafe && !selected.includes(item.id)) ||
                    syncingKey === pullKey(item.id)
                  }
                  onCheckedChange={() => toggle(item.id)}
                  aria-label={item.id}
                />
                <button
                  type="button"
                  onClick={() => setFocused(item.id)}
                  className={cn(
                    "min-w-0 flex-1 truncate text-left font-mono text-xs",
                    missing && "text-destructive line-through",
                    unsafe && "text-destructive",
                    syncState === "hub_only" && "text-muted-foreground"
                  )}
                  title={
                    missing
                      ? t("missing")
                      : unsafe
                        ? t("issues.invalid-id")
                        : syncState === "diff"
                          ? `${item.id} · ${tHub("diffWithHub")}`
                          : item.id
                  }
                >
                  {item.id}
                </button>
                {syncingKey === pullKey(item.id) ? (
                  <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-muted-foreground" />
                ) : syncState === "hub_only" ? (
                  <Cloud
                    className="h-3.5 w-3.5 shrink-0 text-muted-foreground"
                    aria-label="Hub"
                  />
                ) : syncState === "diff" ? (
                  <span
                    className="h-2 w-2 shrink-0 rounded-full bg-amber-500"
                    title={tHub("diffWithHub")}
                  />
                ) : null}
                {unsafe ? (
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                ) : null}
                <span
                  className="shrink-0 text-[11px] text-muted-foreground"
                  title={t("usedBy", { count })}
                >
                  {count || ""}
                </span>
              </li>
            )
          })}
          {rows.length === 0 ? (
            <li className="px-2 py-1 text-xs text-muted-foreground">
              {t("noMatch")}
            </li>
          ) : null}
        </ul>
      </div>
      <AssetDetail
        kind={kind}
        id={focused}
        usage={usage}
        reloadTick={reloadTick}
        syncState={focusedSyncState}
        hubDescription={focusedCandidate?.description ?? null}
        canWriteHub={canWriteHub}
        syncingKey={syncingKey}
        onPull={
          pull
            ? async (assetId) => {
                const ok = await pull(assetId)
                if (ok) setReloadTick((n) => n + 1)
              }
            : undefined
        }
        onPush={push}
      />
    </div>
  )
}

/** 右侧详情：skill 渲染 SKILL.md（去掉 frontmatter），MCP 显示 JSON。 */
function AssetDetail({
  kind,
  id,
  usage,
  reloadTick = 0,
  syncState,
  hubDescription = null,
  canWriteHub = false,
  syncingKey = null,
  onPull,
  onPush,
}: {
  kind: AssetKind
  id: string | null
  usage: Map<string, number>
  reloadTick?: number
  syncState?: HubAssetSyncState
  hubDescription?: string | null
  canWriteHub?: boolean
  syncingKey?: string | null
  onPull?: (id: string) => Promise<void>
  onPush?: (id: string) => Promise<void>
}) {
  const t = useTranslations("ExpertsSettings")
  const tHub = useTranslations("HubSync")
  // 结果带上请求键：键和当前不一致就是还在加载，不需要单独的 loading 状态。
  const [result, setResult] = useState<{
    key: string
    text: string | null
  } | null>(null)
  const key = `${kind}/${id}/${reloadTick}`

  useEffect(() => {
    if (!id || syncState === "hub_only") return
    let active = true
    call<string | null>("expert.asset", { kind, id }).then(
      (text) =>
        active && setResult({ key: `${kind}/${id}/${reloadTick}`, text }),
      () =>
        active && setResult({ key: `${kind}/${id}/${reloadTick}`, text: null })
    )
    return () => {
      active = false
    }
  }, [kind, id, reloadTick, syncState])

  const loading = syncState !== "hub_only" && result?.key !== key
  const text =
    loading || syncState === "hub_only" ? null : (result?.text ?? null)
  if (!id)
    return <p className="p-4 text-xs text-muted-foreground">{t("pickAsset")}</p>
  const body =
    kind === "skills" && text
      ? text.replace(/^---\n[\s\S]*?\n---\n?/, "")
      : text
  return (
    <div className="min-h-0 min-w-0 overflow-auto p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <h4 className="font-mono text-sm font-semibold">{id}</h4>
        <span className="text-xs text-muted-foreground">
          {t("usedBy", { count: usage.get(id) ?? 0 })}
        </span>
        {syncState === "diff" ||
        (syncState === "local_only" && canWriteHub && onPush) ? (
          <div className="ml-auto flex items-center gap-1.5">
            {syncState === "diff" ? (
              <span className="text-xs text-amber-600 dark:text-amber-400">
                {tHub("diffWithHub")}
              </span>
            ) : null}
            {syncState === "diff" && onPull ? (
              <Button
                size="sm"
                variant="outline"
                className="h-6 px-2 text-xs"
                disabled={syncingKey !== null}
                onClick={() => void onPull(id)}
              >
                <CloudDownload className="mr-1 h-3 w-3" />
                {tHub("pullFromHub")}
              </Button>
            ) : null}
            {canWriteHub && onPush ? (
              <Button
                size="sm"
                variant="outline"
                className="h-6 px-2 text-xs"
                disabled={syncingKey !== null}
                onClick={() => void onPush(id)}
              >
                <CloudUpload className="mr-1 h-3 w-3" />
                {tHub("pushToHub")}
              </Button>
            ) : null}
          </div>
        ) : null}
        {syncState === "hub_only" && onPull ? (
          <Button
            size="sm"
            variant="outline"
            className="ml-auto h-6 px-2 text-xs"
            disabled={syncingKey !== null}
            onClick={() => void onPull(id)}
          >
            <CloudDownload className="mr-1 h-3 w-3" />
            {tHub("pullFromHub")}
          </Button>
        ) : null}
      </div>
      {syncState === "hub_only" ? (
        hubDescription ? (
          <p className="text-xs text-muted-foreground">{hubDescription}</p>
        ) : null
      ) : loading ? (
        <Loader2 className="h-4 w-4 animate-spin text-muted-foreground" />
      ) : !body ? (
        <p className="text-xs text-muted-foreground">{t("noDetail")}</p>
      ) : kind === "skills" ? (
        <Suspense fallback={null}>
          <LazyMessageResponse>{body}</LazyMessageResponse>
        </Suspense>
      ) : (
        <pre className="whitespace-pre-wrap break-all rounded-md bg-muted/30 p-3 text-xs">
          {body}
        </pre>
      )}
    </div>
  )
}
