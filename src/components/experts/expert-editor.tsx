"use client"

import { useCallback, useEffect, useState } from "react"
import {
  AlertTriangle,
  ChevronDown,
  Copy,
  FileJson,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Trash2,
} from "lucide-react"
import { useTranslations } from "next-intl"

import { SyncMark } from "@/components/hub/sync-mark"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { useAgentProfiles } from "@/hooks/use-agent-profiles"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { toErrorMessage } from "@/lib/app-error"
import { EXPERTS_TOPIC, useDataReload } from "@/lib/data-watch"
import { toast } from "@/lib/notify"
import { confirmDialog } from "@/lib/platform"
import { hubAssetsState, type HubAssetsState } from "@/lib/transport"
import { cn } from "@/lib/utils"
import { useToolsSettingsStore } from "@/stores/tools-settings-store"
import { AbilitySection, ASSET_KINDS } from "./expert-abilities"
import { ExpertAvatarPicker } from "./expert-avatar"
import {
  call,
  duplicateExpert,
  useExpertCatalog,
  useExperts,
  type Expert,
  type ExpertEntry,
} from "./expert-catalog"
import { ExpertMemory, useExpertMemory } from "./expert-memory"
import {
  useExpertRuntimeStore,
  useGlobalExpertRuntimes,
} from "./expert-runtime-store"
import { ExpertRunForm, runOf, saveRun, type RunDraft } from "./expert-settings"
import { agentModelLabel, configModel } from "./group-experts"
import { openExpertTab, startExpertThread } from "./thread-workspace-tabs"

/** 页面上正在编辑的一份：专家字段 + 提示词正文，一起保存。 */
interface Draft {
  expert: Expert
  promptText: string
}

/** 正在编辑的专家：`base` 是开始编辑时磁盘上的样子。 */
interface Editing {
  base: ExpertEntry
  draft: Draft
}

const draftOf = (entry: ExpertEntry): Draft => ({
  expert: entry.expert,
  promptText: entry.promptText ?? "",
})
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/** 没保存的修改，专家 id → 内容：切到别的标签时编辑器会卸载，回来接着改。保存、撤销、删除后去掉。 */
const unsaved = new Map<
  string,
  { edits: Editing | null; run: RunDraft | null }
>()

const LOCAL_ASSETS: HubAssetsState = {
  canEdit: true,
  shared: [],
  localOnly: [],
  problems: {},
}

/** 本机专家、提示词、Skill、MCP 的共享状态；从 Hub 更新后连同专家目录一起重读。 */
function useHubAssets() {
  const [state, setState] = useState(LOCAL_ASSETS)
  const load = useCallback(
    () => hubAssetsState().then(setState, () => setState(LOCAL_ASSETS)),
    []
  )
  useEffect(() => {
    void load()
  }, [load])
  const reload = useCallback(
    () => Promise.all([load(), useExpertCatalog.getState().reload(0)]),
    [load]
  )
  useDataReload(EXPERTS_TOPIC, reload)
  return state
}

const NOTICE = "space-y-0.5 rounded-md border px-3 py-2 text-xs"

/** 一个专家的设置（阅读区的专家标签）：提示词与能力（含记忆）两页，默认的 Agent、模型、目录在标题下点开；改了才浮出保存条。 */
export function ExpertEditor({
  id,
  onDeleted,
}: {
  id: string
  onDeleted: () => void
}) {
  const t = useTranslations("ExpertsSettings")
  // 编辑的是本机的专家。
  const { catalog, loading, error, reload } = useExperts(0)
  const {
    entries: runtimes,
    loaded,
    reload: reloadRuntimes,
  } = useGlobalExpertRuntimes()
  const runtime = runtimes.find((entry) => entry.id === id) ?? null
  const { agents } = useAgentProfiles(0)
  const { openFilePreview } = useWorkspaceRuntimeActions()
  const hub = useHubAssets()
  const memory = useExpertMemory(id)
  // null = 没改过，直接显示磁盘内容；改过的留着，目录随时会因 Hub 更新而重读。
  const [edits, setEdits] = useState<Editing | null>(
    () => unsaved.get(id)?.edits ?? null
  )
  // null = 没改过运行设置
  const [run, setRun] = useState<RunDraft | null>(
    () => unsaved.get(id)?.run ?? null
  )
  // 保存、撤销后运行表单从头读一遍
  const [revision, setRevision] = useState(0)
  const [saving, setSaving] = useState(false)

  const defaultConfig = useExpertRuntimeStore((state) => state.defaultConfig)
  const { scope, config: chosen } = run ?? runOf(runtime)
  const ownConfig = [
    chosen,
    scope === "local" ? runtime?.globalConfig : null,
  ].find((config) => config?.agent)
  // 改了还没保存的也照着显示
  const runConfig = ownConfig ?? defaultConfig
  const agent = runConfig?.agent
  const program = useToolsSettingsStore((state) =>
    agent ? state.programs[agent] : undefined
  )
  const loadProgram = useToolsSettingsStore((state) => state.loadProgram)
  useEffect(() => {
    if (agent && !program) void loadProgram(agent)
  }, [agent, program, loadProgram])
  const agentVersion = program && "version" in program ? program.version : null

  const latest = catalog?.experts.find((entry) => entry.id === id)
  const selected = edits?.base ?? latest
  const draft = edits?.draft ?? (latest && draftOf(latest))
  const dirty = !!edits || !!run
  useEffect(() => {
    if (dirty) unsaved.set(id, { edits, run })
    else unsaved.delete(id)
  }, [id, dirty, edits, run])

  const setDraft = (next: Draft) =>
    selected &&
    setEdits(
      same(next, draftOf(selected)) ? null : { base: selected, draft: next }
    )
  const setExpert = (patch: Partial<Expert>) =>
    draft && setDraft({ ...draft, expert: { ...draft.expert, ...patch } })
  const resetRun = () => {
    setRun(null)
    setRevision((current) => current + 1)
  }

  const activePromptId = draft?.expert.prompt || id
  const locked = (label: string) => !hub.canEdit && hub.shared.includes(label)
  const readOnly = locked(`expert/${id}`)
  const promptReadOnly = readOnly || locked(`prompt/${activePromptId}`)
  const problems = [`expert/${id}`, `prompt/${activePromptId}`].filter(
    (label) => hub.problems[label]
  )
  const sharedWith =
    catalog?.experts.filter(
      (entry) =>
        entry.id !== id &&
        !!selected?.expert.prompt &&
        entry.expert.prompt === selected.expert.prompt
    ) ?? []

  const attempt = async (action: () => Promise<unknown>) => {
    try {
      await action()
    } catch (cause) {
      toast.error(toErrorMessage(cause))
    }
  }

  const save = async () => {
    if (!selected || !draft) return
    if (edits && !same(selected, latest)) {
      toast.error(t("changedElsewhere"))
      return
    }
    setSaving(true)
    await attempt(async () => {
      if (edits) {
        await call("expert.save", {
          id,
          expert: draft.expert,
          // 只在改过时写提示词文件，没改不碰（可能被别的专家共用）。
          promptText:
            draft.promptText !== (selected.promptText ?? "")
              ? draft.promptText
              : null,
          modified: selected.modified,
        })
        await reload()
        setEdits(null)
      }
      // 所有设备共用的运行设置也写在专家文件里，放在后面，免得把上面那次当成「别处改过」
      if (run) await saveRun(id, run, runtime, readOnly)
      await Promise.all([reload(), reloadRuntimes()])
      if (run) resetRun()
    })
    setSaving(false)
  }

  const revert = () => {
    setEdits(null)
    resetRun()
  }

  const remove = async () => {
    if (!(await confirmDialog(t("deleteConfirm", { id })))) return
    await attempt(async () => {
      await call("expert.delete", { id })
      unsaved.delete(id)
      onDeleted()
      await reload()
    })
  }

  const duplicate = () =>
    attempt(async () => {
      if (!latest) return
      const copy = await duplicateExpert(latest, runtime?.globalConfig ?? null)
      await reloadRuntimes()
      openExpertTab(
        copy,
        useExpertCatalog
          .getState()
          .byDevice[0]?.catalog?.experts.find((entry) => entry.id === copy)
          ?.expert.name
      )
    })

  if (!selected || !draft || !catalog)
    return (
      <div className="flex h-full items-center gap-2 bg-background p-5 text-xs text-muted-foreground ws-transparent-bg">
        {error ? (
          <span className="text-destructive">{error}</span>
        ) : loading ? (
          <Loader2
            aria-label={t("loading")}
            className="size-3.5 animate-spin"
          />
        ) : null}
      </div>
    )

  const abilities = ASSET_KINDS.reduce(
    (count, kind) => count + draft.expert[kind].length,
    memory.entries?.length ?? 0
  )
  const agentLabel = agentModelLabel(
    // 版本紧跟 Agent 名字，免得看成模型的
    agents.map((item) =>
      item.id === agent && agentVersion
        ? { ...item, name: `${item.name} ${agentVersion}` }
        : item
    ),
    agent,
    configModel(runConfig)
  )
  const tab = (value: string, label: string, count?: number) => (
    <TabsTrigger value={value} className="px-3 text-xs">
      {label}
      {count ? (
        <span className="text-muted-foreground tabular-nums">{count}</span>
      ) : null}
    </TabsTrigger>
  )

  return (
    <div
      data-expert-editor={id}
      className="relative flex h-full min-h-0 flex-col bg-background ws-transparent-bg"
    >
      <header className="flex shrink-0 items-center gap-3 px-5 pt-4 pb-3">
        <fieldset disabled={readOnly} className="contents">
          <ExpertAvatarPicker
            value={draft.expert.avatar}
            onChange={(avatar) => setExpert({ avatar })}
          />
        </fieldset>
        <div className="min-w-0 flex-1">
          <input
            aria-label={t("name")}
            value={draft.expert.name}
            readOnly={readOnly}
            onChange={(event) => setExpert({ name: event.target.value })}
            className="-ml-1.5 h-7 w-full max-w-md truncate rounded-md border border-transparent bg-transparent px-1.5 text-base font-semibold outline-none hover:border-border focus:border-ring read-only:hover:border-transparent"
          />
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            {loaded ? (
              <Popover>
                <PopoverTrigger asChild>
                  <button
                    type="button"
                    className="-ml-1.5 flex h-6 min-w-0 items-center gap-1 rounded-md px-1.5 outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-[state=open]:bg-accent data-[state=open]:text-foreground"
                  >
                    <span className="truncate">
                      {!agentLabel
                        ? t("run.title")
                        : ownConfig
                          ? agentLabel
                          : t("run.agentDefault", { name: agentLabel })}
                    </span>
                    <ChevronDown
                      aria-hidden="true"
                      className="size-3 shrink-0"
                    />
                  </button>
                </PopoverTrigger>
                <PopoverContent
                  align="start"
                  aria-label={t("run.title")}
                  className="max-h-(--radix-popover-content-available-height) w-96 max-w-[calc(100vw-2rem)] overflow-auto px-3 py-1"
                >
                  <ExpertRunForm
                    key={revision}
                    expertId={id}
                    entry={runtime}
                    value={run ?? runOf(runtime)}
                    readOnly={readOnly}
                    onChange={setRun}
                  />
                </PopoverContent>
              </Popover>
            ) : null}
            {hub.shared.includes(`expert/${id}`) ? (
              <span className="shrink-0">{t("shared")}</span>
            ) : null}
            <SyncMark
              problem={hub.problems[`expert/${id}`]}
              localOnly={hub.localOnly?.includes(`expert/${id}`)}
            />
          </p>
        </div>
        <Button
          size="sm"
          className="shrink-0"
          onClick={() => void attempt(() => startExpertThread(id))}
        >
          <MessageSquare className="mr-1.5 size-3.5" />
          {t("chat")}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              size="icon"
              variant="ghost"
              className="size-8 shrink-0"
              aria-label={t("more")}
              title={t("more")}
            >
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem
              onSelect={() =>
                void openFilePreview(`${catalog.home}/experts/${id}.json`)
              }
            >
              <FileJson />
              {t("openFile")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void duplicate()}>
              <Copy />
              {t("duplicate")}
            </DropdownMenuItem>
            <DropdownMenuItem
              variant="destructive"
              disabled={readOnly}
              onSelect={() => void remove()}
            >
              <Trash2 />
              {t("delete")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </header>

      {error || selected.error || selected.issues.length + problems.length ? (
        <div className="shrink-0 space-y-2 px-5 pb-3">
          {error ? (
            <p className={`${NOTICE} border-destructive/30 text-destructive`}>
              <AlertTriangle className="mr-1.5 inline size-3.5" />
              {error}
            </p>
          ) : null}
          {selected.error ? (
            <p className={`${NOTICE} border-destructive/30 text-destructive`}>
              {t("invalid", { error: selected.error })}
            </p>
          ) : null}
          {selected.issues.length > 0 ? (
            <ul className={`${NOTICE} border-destructive/30 text-destructive`}>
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
          {problems.length > 0 ? (
            <ul
              className={`${NOTICE} border-amber-500/40 text-amber-700 dark:text-amber-400`}
            >
              {problems.map((label) => (
                <li key={label}>
                  {t("notSynced", { id: label, reason: hub.problems[label] })}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <Tabs
        defaultValue="prompt"
        className="flex min-h-0 flex-1 flex-col gap-0"
      >
        <div className="shrink-0 border-b px-3">
          <TabsList variant="line" className="h-10">
            {tab("prompt", t("prompt"))}
            {tab("abilities", t("abilities"), abilities)}
          </TabsList>
        </div>

        <TabsContent
          value="prompt"
          className={cn(
            "flex min-h-0 flex-1 flex-col gap-2 p-5",
            dirty && "pb-18"
          )}
        >
          {sharedWith.length > 0 ? (
            <p className="shrink-0 text-xs text-amber-600 dark:text-amber-500">
              {t("promptShared", {
                names: sharedWith
                  .map((entry) => entry.expert.name || entry.id)
                  .join("、"),
              })}
            </p>
          ) : null}
          <Textarea
            aria-label={t("prompt")}
            className="min-h-0 flex-1 resize-none rounded-md font-mono text-[13px] leading-6"
            value={draft.promptText}
            readOnly={promptReadOnly}
            onChange={(event) =>
              setDraft({ ...draft, promptText: event.target.value })
            }
          />
        </TabsContent>

        {/* 写到一半的记忆不因切页丢掉 */}
        <TabsContent
          value="abilities"
          forceMount
          className="min-h-0 flex-1 overflow-auto px-5 pb-20"
        >
          <div className="space-y-4 pt-2">
            {ASSET_KINDS.map((kind) => (
              <AbilitySection
                key={kind}
                kind={kind}
                selected={draft.expert[kind]}
                catalog={catalog}
                hub={hub}
                readOnly={readOnly}
                onChange={(items) => setExpert({ [kind]: items })}
              />
            ))}
            {memory.entries ? (
              <ExpertMemory
                expertId={id}
                entries={memory.entries}
                reload={memory.reload}
              />
            ) : null}
          </div>
        </TabsContent>
      </Tabs>

      {dirty ? (
        <div className="absolute inset-x-0 bottom-4 z-10 mx-auto flex w-fit items-center gap-2 rounded-lg border bg-popover py-1.5 pr-1.5 pl-3 text-xs shadow-lg">
          <span>{t("dirty")}</span>
          <Button size="sm" variant="ghost" onClick={revert} disabled={saving}>
            {t("revert")}
          </Button>
          <Button size="sm" onClick={() => void save()} disabled={saving}>
            {saving ? (
              <Loader2 className="mr-1.5 size-3.5 animate-spin" />
            ) : null}
            {t("save")}
          </Button>
        </div>
      ) : null}
    </div>
  )
}
