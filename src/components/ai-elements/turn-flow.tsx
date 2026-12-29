"use client"

import { useState, type ReactNode } from "react"
import { useTranslations } from "next-intl"
import {
  ChevronRight,
  FileInput,
  FilePen,
  Globe,
  Loader2,
  Search,
  Terminal,
  Trash2,
  Wrench,
} from "lucide-react"
import { MessageResponse } from "@/components/ai-elements/message"
import type { GroupLogLine } from "@/lib/agent/berth-group"
import { cn } from "@/lib/utils"

const ICONS = {
  read: Search,
  search: Search,
  fetch: Globe,
  edit: FilePen,
  delete: Trash2,
  execute: Terminal,
  tool: Wrench,
}
type Kind = keyof typeof ICONS

const kindOf = (step: GroupLogLine): Kind =>
  step.kind && step.kind in ICONS ? (step.kind as Kind) : "tool"

const LOOK: readonly Kind[] = ["read", "search", "fetch", "tool"]

/** 只是看了看：读、搜、访问网页，和没有内容可展开的工具。相邻的合成一行；失败的单独显示。 */
const isLook = (step: GroupLogLine) =>
  !step.error &&
  LOOK.includes(kindOf(step)) &&
  (kindOf(step) !== "tool" || (!step.output && !step.diff && !step.running))

type Block =
  | { text: string }
  | { look: GroupLogLine[] }
  | { step: GroupLogLine }

/** 按发生的顺序排：步骤插在它的 `at` 处，把回答文字切开。旧对话没有 `at`，步骤都在最前。 */
export function turnBlocks(text: string, steps: readonly GroupLogLine[]) {
  const blocks: Block[] = []
  let from = 0
  const say = (to: number) => {
    const part = text.slice(from, to).trim()
    if (part) blocks.push({ text: part })
    from = Math.max(from, to)
  }
  for (const step of steps) {
    say(step.at ?? 0)
    const last = blocks[blocks.length - 1]
    if (!isLook(step)) blocks.push({ step })
    else if (last && "look" in last) last.look.push(step)
    else blocks.push({ look: [step] })
  }
  say(text.length)
  return blocks
}

/** 一轮回答：说的话和做的事按顺序排开，每一步点开看内容。 */
export function TurnFlow({
  text,
  steps,
  running = false,
  onOpenFile,
}: {
  text: string
  steps: readonly GroupLogLine[]
  running?: boolean
  onOpenFile: (path: string) => void
}) {
  const t = useTranslations("BerthTasks.threads.turn")
  const blocks = turnBlocks(text, steps)
  const last = blocks[blocks.length - 1]
  const thinking =
    running && !steps.some((step) => step.running) && !(last && "text" in last)
  return (
    <div className="flex flex-col gap-4">
      {blocks.map((block, index) =>
        "text" in block ? (
          <div key={index} className="text-sm text-foreground [&_li]:py-0">
            <MessageResponse>{block.text}</MessageResponse>
          </div>
        ) : "look" in block ? (
          <LookRow key={index} steps={block.look} onOpenFile={onOpenFile} />
        ) : (
          <StepRow key={index} step={block.step} onOpenFile={onOpenFile} />
        )
      )}
      {thinking ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 aria-hidden="true" className="size-3.5 animate-spin" />
          {t("thinking")}
        </div>
      ) : null}
    </div>
  )
}

/** 步骤里能换成「读取 a.ts」这种说法的：有文件的读 / 改 / 删；其余照工具自己的标题。 */
function useStepLabel() {
  const t = useTranslations("BerthTasks.threads.turn")
  return (step: GroupLogLine, live = false) => {
    const kind = kindOf(step)
    if ((kind === "read" || kind === "edit" || kind === "delete") && step.path)
      return t(`${live ? "live" : "step"}.${kind}`, {
        name: step.path.split(/[\\/]/).pop() || step.path,
      })
    return step.text.replace(/^`+|`+$/g, "")
  }
}

function Row({
  kind,
  running,
  defaultOpen = false,
  label,
  aside,
  action,
  children,
}: {
  kind: Kind
  running?: boolean
  defaultOpen?: boolean
  label: ReactNode
  aside?: ReactNode
  action?: ReactNode
  children?: ReactNode
}) {
  // 没点过时跟着默认走：命令跑到一半失败了会自己展开
  const [chosen, setChosen] = useState<boolean | null>(null)
  const open = Boolean(children) && (chosen ?? defaultOpen)
  const Icon = running ? Loader2 : ICONS[kind]
  return (
    <div className="group/step text-xs text-muted-foreground">
      <div className="flex items-center gap-1">
        <button
          type="button"
          aria-expanded={children ? open : undefined}
          disabled={!children}
          onClick={() => setChosen(!open)}
          className="flex min-w-0 items-center gap-2 py-0.5 text-left enabled:hover:text-foreground"
        >
          <Icon
            aria-hidden="true"
            className={cn("size-3.5 shrink-0", running && "animate-spin")}
          />
          <span className="truncate">{label}</span>
          {aside}
          {children ? (
            <ChevronRight
              aria-hidden="true"
              className={cn(
                "size-3 shrink-0 transition-transform",
                open
                  ? "rotate-90"
                  : "opacity-0 group-focus-within/step:opacity-100 group-hover/step:opacity-100"
              )}
            />
          ) : null}
        </button>
        {action}
      </div>
      {open ? <div className="mt-1 ml-[22px]">{children}</div> : null}
    </div>
  )
}

function OpenButton({
  path,
  onOpenFile,
}: {
  path: string
  onOpenFile: (path: string) => void
}) {
  const t = useTranslations("BerthTasks.threads.turn")
  return (
    <button
      type="button"
      aria-label={t("open", { path })}
      title={t("open", { path })}
      onClick={() => onOpenFile(path)}
      className="flex size-5 shrink-0 items-center justify-center rounded opacity-0 group-focus-within/step:opacity-100 group-hover/step:opacity-100 hover:bg-accent hover:text-foreground"
    >
      <FileInput aria-hidden="true" className="size-3.5" />
    </button>
  )
}

function LookRow({
  steps,
  onOpenFile,
}: {
  steps: readonly GroupLogLine[]
  onOpenFile: (path: string) => void
}) {
  const t = useTranslations("BerthTasks.threads.turn")
  const label = useStepLabel()
  // 只有一步：直接写是什么，不用再点开
  const [only] = steps
  if (steps.length === 1)
    return (
      <Row
        kind={kindOf(only)}
        running={only.running}
        label={
          <span title={only.path ?? only.text}>
            {label(only, only.running)}
          </span>
        }
        action={
          kindOf(only) === "read" && only.path ? (
            <OpenButton path={only.path} onOpenFile={onOpenFile} />
          ) : null
        }
      />
    )
  const current = [...steps].reverse().find((step) => step.running)
  const summary = (["read", "search", "fetch", "tool"] as const)
    .flatMap((kind) => {
      const of = steps.filter((step) => kindOf(step) === kind)
      // 同一个文件读几次算一个
      const count = new Set(
        of.map((step, index) => (kind === "read" && step.path) || index)
      ).size
      return count > 0 ? [t(`count.${kind}`, { count })] : []
    })
    .join(t("separator"))
  return (
    <Row
      kind={kindOf(steps[0])}
      running={Boolean(current)}
      label={current ? label(current, true) : summary}
    >
      <ul className="space-y-0.5">
        {steps.map((step, index) => {
          const { path } = step
          return (
            <li key={index} title={path ?? step.text} className="truncate">
              {kindOf(step) === "read" && path ? (
                <button
                  type="button"
                  onClick={() => onOpenFile(path)}
                  className="hover:text-foreground hover:underline"
                >
                  {label(step)}
                </button>
              ) : (
                label(step)
              )}
            </li>
          )
        })}
      </ul>
    </Row>
  )
}

const BODY =
  "max-h-56 overflow-auto rounded-md bg-muted py-1.5 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]"

function StepRow({
  step,
  onOpenFile,
}: {
  step: GroupLogLine
  onOpenFile: (path: string) => void
}) {
  const t = useTranslations("BerthTasks.threads.turn")
  const label = useStepLabel()
  const kind = kindOf(step)
  const { path } = step
  const name = label(step, step.running)
  const seconds = (step.ms ?? 0) / 1000
  const time =
    seconds >= 60
      ? t("minutes", {
          minutes: Math.floor(seconds / 60),
          seconds: Math.floor(seconds % 60),
        })
      : seconds >= 0.1 && kind !== "edit"
        ? t("seconds", { seconds: seconds.toFixed(seconds < 10 ? 1 : 0) })
        : null
  return (
    <Row
      kind={kind}
      running={step.running}
      defaultOpen={step.error}
      label={
        <span
          title={path ?? step.text}
          className={cn(
            "text-foreground",
            kind === "execute" && "font-mono text-[11.5px]"
          )}
        >
          {name}
        </span>
      }
      aside={
        <span className="flex shrink-0 gap-1 tabular-nums">
          {step.added ? (
            <span className="text-git-added">+{step.added}</span>
          ) : null}
          {step.removed ? (
            <span className="text-git-deleted">−{step.removed}</span>
          ) : null}
          {step.error ? (
            <span className="text-destructive">{t("failed")}</span>
          ) : (
            time
          )}
        </span>
      }
      action={
        kind === "edit" && path && !step.error ? (
          <OpenButton path={path} onOpenFile={onOpenFile} />
        ) : null
      }
    >
      {step.diff ? (
        <div className={BODY}>
          {step.diff.split("\n").map((line, index) => (
            <div
              key={index}
              className={cn(
                "min-h-[1lh] px-2.5",
                line[0] === "+" && "bg-git-added/15",
                line[0] === "-" && "bg-git-deleted/15",
                line === "@@" && "text-muted-foreground"
              )}
            >
              {line === "@@" ? "⋯" : line}
            </div>
          ))}
        </div>
      ) : step.output ? (
        <pre className={cn(BODY, "px-2.5")}>{step.output}</pre>
      ) : null}
    </Row>
  )
}
