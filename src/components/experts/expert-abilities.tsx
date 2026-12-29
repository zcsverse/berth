"use client"

import { lazy, Suspense, useEffect, useState } from "react"
import { AlertTriangle, Loader2, Plus, X } from "lucide-react"
import { useFormatter, useTranslations } from "next-intl"
import { SyncMark } from "@/components/hub/sync-mark"
import { Button } from "@/components/ui/button"
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import type { HubAssetsState } from "@/lib/transport"
import { cn } from "@/lib/utils"
import {
  call,
  versionLabel,
  type Asset,
  type AssetKind,
  type Catalog,
} from "./expert-catalog"

// 首屏不带入 streamdown / parse5：仅在展开技能详情时按需加载 markdown 渲染器。
const LazyMessageResponse = lazy(() =>
  import("@/components/ai-elements/message").then((m) => ({
    default: m.MessageResponse,
  }))
)

export const ASSET_KINDS: AssetKind[] = ["skills", "mcp", "plugins"]

/** 随 Hub 同步的资产在 `HubAssetsState` 里的前缀（插件包各设备自己装，不同步）。 */
const HUB_KIND: Partial<Record<AssetKind, string>> = {
  skills: "skill",
  mcp: "mcp",
}

/** 一类能力：已经给了这个专家的逐行列出，点名字展开说明；「添加」里搜索其余的。 */
export function AbilitySection({
  kind,
  selected,
  catalog,
  hub,
  readOnly,
  onChange,
}: {
  kind: AssetKind
  selected: string[]
  catalog: Catalog
  hub: HubAssetsState
  readOnly: boolean
  onChange: (items: string[]) => void
}) {
  const t = useTranslations("ExpertsSettings")
  const [adding, setAdding] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  const candidates = catalog[kind]
  const invalid = catalog.invalid[kind]
  // 不合规的启动会被拒，不给加
  const addable = candidates.filter(
    (item) => !selected.includes(item.id) && !invalid.includes(item.id)
  )
  const canAdd = !readOnly && addable.length > 0
  if (selected.length === 0 && !canAdd) return null

  return (
    <section>
      <div className="flex h-10 items-center justify-between border-b border-border/60">
        <h3 className="text-xs font-medium text-muted-foreground">
          {t(`kinds.${kind}`)}
        </h3>
        {canAdd ? (
          <Popover open={adding} onOpenChange={setAdding}>
            <PopoverTrigger asChild>
              <Button
                size="sm"
                variant="ghost"
                className="h-7 text-xs"
                aria-label={`${t("add")} ${t(`kinds.${kind}`)}`}
              >
                <Plus className="mr-1 size-3.5" />
                {t("add")}
              </Button>
            </PopoverTrigger>
            <PopoverContent align="end" className="w-96 p-0">
              <Command>
                <CommandInput
                  className="h-9"
                  placeholder={t("search", { count: addable.length })}
                />
                <CommandList className="max-h-72">
                  <CommandEmpty>{t("noMatch")}</CommandEmpty>
                  {addable.map((item) => (
                    <CommandItem
                      key={item.id}
                      value={item.id}
                      keywords={item.description ? [item.description] : []}
                      onSelect={() => onChange([...selected, item.id])}
                      className="flex-col items-start gap-0"
                    >
                      <span className="flex w-full items-baseline gap-3">
                        <span className="min-w-0 flex-1 truncate text-[13px]">
                          {item.id}
                        </span>
                        <AssetVersion asset={item} />
                      </span>
                      {item.description ? (
                        <span className="max-w-full truncate text-xs text-muted-foreground">
                          {item.description}
                        </span>
                      ) : null}
                    </CommandItem>
                  ))}
                </CommandList>
              </Command>
            </PopoverContent>
          </Popover>
        ) : null}
      </div>
      <ul>
        {selected.map((id) => {
          const known = candidates.find((item) => item.id === id)
          const unsafe = invalid.includes(id)
          const hubId = `${HUB_KIND[kind]}/${id}`
          const expanded = open === id
          return (
            <li key={id} className="border-b border-border/60">
              <div className="group/row flex min-h-11 items-center gap-2 py-1.5">
                <button
                  type="button"
                  aria-expanded={expanded}
                  title={
                    unsafe
                      ? t("issues.invalid-id")
                      : known
                        ? undefined
                        : t("missing")
                  }
                  onClick={() => setOpen(expanded ? null : id)}
                  className="min-w-0 flex-1 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span
                    className={cn(
                      "block truncate text-[13px]",
                      !known && "text-destructive line-through",
                      unsafe && "text-destructive"
                    )}
                  >
                    {id}
                  </span>
                  {known?.description ? (
                    <span className="block truncate text-xs text-muted-foreground">
                      {known.description}
                    </span>
                  ) : null}
                </button>
                {known ? <AssetVersion asset={known} /> : null}
                {unsafe ? (
                  <AlertTriangle className="size-3.5 shrink-0 text-amber-500" />
                ) : null}
                <SyncMark
                  problem={hub.problems[hubId]}
                  localOnly={hub.localOnly?.includes(hubId)}
                />
                {readOnly ? null : (
                  <button
                    type="button"
                    aria-label={`${t("remove")} ${id}`}
                    title={t("remove")}
                    onClick={() => onChange(selected.filter((x) => x !== id))}
                    className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground opacity-0 outline-none hover:bg-accent hover:text-foreground focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover/row:opacity-100 [@media(hover:none)]:opacity-100"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </div>
              {expanded ? (
                <AbilityDetail
                  kind={kind}
                  id={id}
                  users={
                    catalog.experts.filter((entry) =>
                      entry.expert[kind].includes(id)
                    ).length
                  }
                  problem={hub.problems[hubId]}
                />
              ) : null}
            </li>
          )
        })}
      </ul>
    </section>
  )
}

/** 版本与更新日期。 */
function AssetVersion({ asset }: { asset: Asset }) {
  const format = useFormatter()
  const parts = [
    asset.version ? versionLabel(asset.version) : "",
    asset.modified
      ? format.dateTime(asset.modified, {
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
        })
      : "",
  ].filter(Boolean)
  return (
    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
      {parts.join(" · ")}
    </span>
  )
}

/** 展开的说明：skill 渲染 SKILL.md（去掉 frontmatter），MCP 显示 JSON，并说明几个专家在用、为什么没同步。 */
function AbilityDetail({
  kind,
  id,
  users,
  problem,
}: {
  kind: AssetKind
  id: string
  users: number
  problem?: string
}) {
  const t = useTranslations("ExpertsSettings")
  // undefined = 还在读；null = 没有说明文件
  const [text, setText] = useState<string | null | undefined>(undefined)
  useEffect(() => {
    let active = true
    call<string | null>("expert.asset", { kind, id }).then(
      (next) => active && setText(next),
      () => active && setText(null)
    )
    return () => {
      active = false
    }
  }, [kind, id])
  const body =
    kind === "skills" ? text?.replace(/^---\n[\s\S]*?\n---\n?/, "") : text
  return (
    <div className="mb-3 max-h-96 space-y-3 overflow-auto rounded-md bg-muted/40 p-3">
      <p className="text-xs text-muted-foreground">
        {t("usedBy", { count: users })}
      </p>
      {problem ? (
        <p className="text-xs text-amber-600 dark:text-amber-400">
          {t("notSynced", { id, reason: problem })}
        </p>
      ) : null}
      {text === undefined ? (
        <Loader2 className="size-4 animate-spin text-muted-foreground" />
      ) : !body ? null : kind === "skills" ? (
        <Suspense fallback={null}>
          <LazyMessageResponse>{body}</LazyMessageResponse>
        </Suspense>
      ) : (
        <pre className="whitespace-pre-wrap break-all text-xs">{body}</pre>
      )}
    </div>
  )
}
