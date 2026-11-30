"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { Check, ChevronRight, Plus, Trash2 } from "lucide-react"
import { toast } from "@/lib/notify"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Textarea } from "@/components/ui/textarea"
import { useWorkspaceRuntimeActions } from "@/hooks/workspace/use-workspace-runtime"
import { useSendToAgent } from "@/hooks/use-send-to-agent"
import {
  type BerthTaskPlanStep,
  type BerthTaskStepView,
  type BerthTaskView,
  saveTask,
} from "@/lib/agent/berth-tasks"
import { cn } from "@/lib/utils"
import {
  keyedLines,
  phasesOf,
  sectionOf,
  stepShown,
  stepTitle,
  type StepShown,
} from "./task-state"

/** 视图里的步骤 → frontmatter 的一步；只保留文件里记过的提交（`checked`）。 */
function planOf(view: BerthTaskView): BerthTaskPlanStep[] {
  return view.steps.map((step, index) => ({
    id: step.id ?? `S${index + 1}`,
    ...(step.title ? { title: step.title } : {}),
    ...(step.phase ? { phase: step.phase } : {}),
    do: step.text,
    change: step.change ?? "",
    verify: step.verify ?? "",
    ...(step.from ? { from: step.from } : {}),
    ...(step.checked && step.commit ? { commit: step.commit.hash } : {}),
    ...(step.result ? { result: step.result } : {}),
    ...(step.status ? { status: step.status } : {}),
    ...(step.reason ? { reason: step.reason } : {}),
  }))
}

function nextId(steps: BerthTaskPlanStep[]): string {
  const max = Math.max(0, ...steps.map((step) => Number(step.id.slice(1)) || 0))
  return `S${max + 1}`
}

const SHOWN_TEXT: Record<StepShown, string> = {
  confirmed: "text-chart-2",
  skipped: "text-muted-foreground",
  awaiting: "text-primary font-medium",
  current: "text-chart-5",
  todo: "text-muted-foreground",
}

/**
 * 任务页的计划区：步骤按阶段分组（做完的阶段收成一行小结），每步一行短标题、出处版本和状态，
 * 点开看做什么、改哪里、验证与结果、这一步的记录。完成由用户说了算：
 * Agent 提交并写了结果的步骤「待你确认」，用户确认或退回；没做的可以跳过（写理由），跳过的可以恢复。
 * 单文件任务可随时编辑（写回 frontmatter 的 `steps`），旧任务只读。
 */
export function TaskSteps({
  folderId,
  view,
  editable,
  focusVersion,
  onSaved,
}: {
  folderId: number
  view: BerthTaskView
  editable: boolean
  /** 想法的某一版被选中：只突出出自这一版的步骤。 */
  focusVersion?: number | null
  onSaved: () => unknown
}) {
  const t = useTranslations("BerthTasks.group")
  const workspace = useWorkspaceRuntimeActions()
  const { send } = useSendToAgent()
  const [draft, setDraft] = useState<BerthTaskPlanStep[] | null>(null)
  const [saving, setSaving] = useState(false)
  const [open, setOpen] = useState<string | null>(null)
  const [skipping, setSkipping] = useState<string | null>(null)
  const [onlyOpen, setOnlyOpen] = useState(false)
  const [openPhases, setOpenPhases] = useState<Record<string, boolean>>({})

  const write = async (steps: BerthTaskPlanStep[]) => {
    setSaving(true)
    try {
      const response = await saveTask(folderId, view.taskDirName, { steps })
      if (!response.ok) {
        toast.error(response.error.message)
        return false
      }
      await onSaved()
      return true
    } catch (cause) {
      toast.error(String(cause))
      return false
    } finally {
      setSaving(false)
    }
  }

  /** 改一步的用户判定，其余原样写回。 */
  const judge = (id: string, patch: Partial<BerthTaskPlanStep>) =>
    write(
      planOf(view).map((step) => {
        if (step.id !== id) return step
        const next = { ...step, ...patch }
        if (!next.status) delete next.status
        if (!next.reason) delete next.reason
        return next
      })
    )

  if (draft) {
    const update = (index: number, patch: Partial<BerthTaskPlanStep>) =>
      setDraft(
        draft.map((step, at) => (at === index ? { ...step, ...patch } : step))
      )
    const field = (index: number, key: "do" | "change" | "verify") => (
      <Textarea
        value={draft[index][key]}
        placeholder={t(`steps.${key}`)}
        aria-label={`${draft[index].id} ${t(`steps.${key}`)}`}
        className={cn(
          "min-h-0 resize-y px-2 py-1 text-xs",
          key === "verify" && "font-mono"
        )}
        rows={key === "do" ? 2 : 1}
        onChange={(event) => update(index, { [key]: event.target.value })}
      />
    )
    const line = (index: number, key: "title" | "phase") => (
      <Input
        value={draft[index][key] ?? ""}
        placeholder={t(`steps.${key}`)}
        aria-label={`${draft[index].id} ${t(`steps.${key}`)}`}
        className={cn("h-7 px-2 text-xs", key === "title" && "font-medium")}
        onChange={(event) => update(index, { [key]: event.target.value })}
      />
    )
    return (
      <section className="space-y-2 py-1">
        <ol className="space-y-3">
          {draft.map((step, index) => (
            <li key={step.id} className="space-y-1">
              <div className="flex items-center gap-1 text-xs font-medium">
                <span className="w-7 shrink-0 font-mono text-muted-foreground">
                  {step.id}
                </span>
                <div className="grid min-w-0 flex-1 grid-cols-[1fr_8rem] gap-1">
                  {line(index, "title")}
                  {line(index, "phase")}
                </div>
                {step.commit ? (
                  <span className="font-mono text-[10px] text-muted-foreground">
                    {step.commit.slice(0, 7)}
                  </span>
                ) : null}
                <button
                  type="button"
                  className="rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-destructive"
                  aria-label={`${t("steps.remove")} ${step.id}`}
                  onClick={() =>
                    setDraft(draft.filter((_, at) => at !== index))
                  }
                >
                  <Trash2 aria-hidden="true" className="size-3.5" />
                </button>
              </div>
              <div className="space-y-1 pl-8">
                {field(index, "do")}
                {field(index, "change")}
                {field(index, "verify")}
              </div>
            </li>
          ))}
        </ol>
        <Button
          size="sm"
          variant="ghost"
          className="h-7 w-full gap-1.5 text-xs"
          onClick={() =>
            setDraft([
              ...draft,
              {
                id: nextId(draft),
                phase: draft[draft.length - 1]?.phase,
                do: "",
                change: "",
                verify: "",
              },
            ])
          }
        >
          <Plus aria-hidden="true" className="size-3.5" />
          {t("steps.add")}
        </Button>
        <div className="flex justify-end gap-1.5">
          <Button
            size="sm"
            variant="ghost"
            className="h-7 text-xs"
            onClick={() => setDraft(null)}
          >
            {t("steps.cancel")}
          </Button>
          <Button
            size="sm"
            className="h-7 text-xs"
            disabled={saving}
            onClick={() =>
              void write(
                draft
                  .filter((step) => step.do.trim() || step.title?.trim())
                  .map((step) => {
                    const next = { ...step }
                    if (!next.title?.trim()) delete next.title
                    if (!next.phase?.trim()) delete next.phase
                    return next
                  })
              ).then((ok) => ok && setDraft(null))
            }
          >
            {t("steps.save")}
          </Button>
        </div>
      </section>
    )
  }

  const phaseSummaries = new Map(
    keyedLines(sectionOf(view.prdText, "阶段小结")).map((item) => [
      item.key,
      item.value,
    ])
  )
  const notes = (sectionOf(view.prdText, "记录") ?? "")
    .split("\n")
    .map((line) => line.replace(/^\s*[-*]\s*/, "").trim())
    .filter(Boolean)
  const shownOf = (step: BerthTaskStepView) => stepShown(step, view.currentStep)
  const finished = (step: BerthTaskStepView) =>
    ["confirmed", "skipped"].includes(shownOf(step))

  const renderStep = (step: BerthTaskStepView) => {
    const shown = shownOf(step)
    const key = step.id ?? step.text
    const expanded = open === key
    const hash = step.commit?.hash
    const stepNotes = step.id
      ? notes.filter((note) =>
          new RegExp(`(^|[^A-Z0-9])${step.id}([^0-9]|$)`).test(note)
        )
      : []
    const dim = focusVersion != null && step.from !== focusVersion
    const hit = focusVersion != null && step.from === focusVersion
    const action = (label: string, onClick: () => void, primary = false) => (
      <button
        key={label}
        type="button"
        disabled={saving}
        className={cn(
          "h-6 rounded border px-2 text-[11px]",
          primary
            ? "border-primary bg-primary text-primary-foreground hover:bg-primary/90"
            : "bg-background hover:bg-accent"
        )}
        onClick={onClick}
      >
        {label}
      </button>
    )
    const actions =
      !editable || !step.id
        ? []
        : shown === "awaiting"
          ? [
              action(
                t("steps.confirm"),
                () => void judge(step.id!, { status: "已确认" }),
                true
              ),
              action(
                t("steps.reject"),
                () =>
                  void send(
                    t("steps.rejectPrompt", {
                      task: view.taskDirName,
                      step: step.id!,
                    })
                  )
              ),
            ]
          : shown === "confirmed"
            ? [
                action(
                  t("steps.reopen"),
                  () => void judge(step.id!, { status: undefined })
                ),
              ]
            : shown === "skipped"
              ? [
                  action(
                    t("steps.restore"),
                    () =>
                      void judge(step.id!, { status: undefined, reason: "" })
                  ),
                ]
              : [
                  action(t("steps.skip"), () => setSkipping(step.id!)),
                  action(t("steps.editOne"), () => setDraft(planOf(view))),
                ]
    return (
      <li
        key={key}
        data-step-state={shown}
        className={cn(
          "border-b border-border/60 transition-opacity last:border-b-0",
          dim && "opacity-35",
          hit && "bg-chart-3/10"
        )}
      >
        <div className="group flex min-h-9 items-center gap-2 px-1 py-1.5">
          <StepIcon shown={shown} />
          <span className="w-6 shrink-0 font-mono text-[11px] text-muted-foreground">
            {step.id}
          </span>
          <button
            type="button"
            aria-expanded={expanded}
            className={cn(
              "min-w-0 flex-1 truncate text-left text-[13px]",
              shown === "confirmed" && "text-muted-foreground",
              shown === "skipped" && "text-muted-foreground line-through",
              shown === "current" && "font-medium"
            )}
            title={step.text}
            onClick={() => setOpen(expanded ? null : key)}
          >
            {stepTitle(step)}
          </button>
          {step.from ? (
            <span
              className={cn(
                "shrink-0 rounded px-1 font-mono text-[10px]",
                hit
                  ? "bg-chart-3 text-background"
                  : "bg-muted text-muted-foreground"
              )}
            >
              v{step.from}
            </span>
          ) : null}
          <span
            className={cn(
              "w-16 shrink-0 text-right text-[11px]",
              SHOWN_TEXT[shown]
            )}
          >
            {t(`steps.shown.${shown}`)}
          </span>
          {actions.length ? (
            <span
              className={cn(
                "flex shrink-0 gap-1",
                shown === "awaiting" ? "" : "invisible group-hover:visible"
              )}
            >
              {actions}
            </span>
          ) : null}
        </div>
        {skipping === step.id ? (
          <SkipReason
            placeholder={t("steps.skipReason")}
            onDone={(reason) => {
              setSkipping(null)
              if (reason !== null)
                void judge(step.id!, { status: "已跳过", reason })
            }}
          />
        ) : null}
        {shown === "skipped" && step.reason ? (
          <p className="-mt-1 pb-2 pl-14 text-xs text-muted-foreground">
            {t("steps.reasonLabel")}：{step.reason}
          </p>
        ) : null}
        {expanded ? (
          <dl className="mb-2 ml-14 mr-1 grid grid-cols-[3.5rem_1fr] gap-x-3 gap-y-1.5 rounded-md bg-muted/50 px-3 py-2.5 text-xs">
            <dt className="text-muted-foreground">{t("steps.do")}</dt>
            <dd className="whitespace-pre-wrap break-words">{step.text}</dd>
            {step.change ? (
              <>
                <dt className="text-muted-foreground">{t("steps.change")}</dt>
                <dd className="break-words">{step.change}</dd>
              </>
            ) : null}
            {step.verify ? (
              <>
                <dt className="text-muted-foreground">{t("steps.verify")}</dt>
                <dd className="break-all font-mono">{step.verify}</dd>
              </>
            ) : null}
            {step.result || hash ? (
              <>
                <dt className="text-muted-foreground">{t("steps.result")}</dt>
                <dd className="flex flex-wrap items-baseline gap-x-2">
                  {step.result ? (
                    <span className="text-chart-2">{step.result}</span>
                  ) : null}
                  {hash ? (
                    <button
                      type="button"
                      className="font-mono text-[11px] text-muted-foreground hover:text-foreground hover:underline"
                      title={step.commit?.subject || hash}
                      onClick={() =>
                        void workspace.openCommitDiff(
                          hash,
                          undefined,
                          step.commit?.subject
                        )
                      }
                    >
                      {hash.slice(0, 7)}
                    </button>
                  ) : null}
                </dd>
              </>
            ) : null}
            {stepNotes.length ? (
              <>
                <dt className="text-muted-foreground">{t("steps.notes")}</dt>
                <dd className="space-y-0.5 text-muted-foreground">
                  {stepNotes.map((note) => (
                    <p key={note}>{note}</p>
                  ))}
                </dd>
              </>
            ) : null}
          </dl>
        ) : null}
      </li>
    )
  }

  const phases = phasesOf(view.steps)
  const grouped = phases.some((group) => group.phase)
  const visible = (steps: BerthTaskStepView[]) =>
    onlyOpen ? steps.filter((step) => !finished(step)) : steps

  return (
    <section className="space-y-1">
      <div className="flex items-center justify-end gap-2">
        {view.steps.length ? (
          <div className="flex rounded-md bg-muted p-0.5 text-[11px]">
            {([false, true] as const).map((value) => (
              <button
                key={String(value)}
                type="button"
                className={cn(
                  "rounded px-2 leading-5 text-muted-foreground",
                  onlyOpen === value &&
                    "bg-background text-foreground shadow-sm"
                )}
                onClick={() => setOnlyOpen(value)}
              >
                {value ? t("steps.unfinished") : t("steps.all")}
              </button>
            ))}
          </div>
        ) : null}
        {editable ? (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 gap-1.5 px-2 text-xs"
            onClick={() =>
              setDraft(
                view.steps.length
                  ? planOf(view)
                  : [{ id: "S1", do: "", change: "", verify: "" }]
              )
            }
          >
            {view.steps.length ? t("steps.edit") : t("steps.add")}
          </Button>
        ) : null}
      </div>
      <div className="border-t border-border">
        {grouped ? (
          phases.map((group, index) => {
            const done = group.steps.every(finished)
            const phaseKey = `${index}:${group.phase}`
            const expanded = openPhases[phaseKey] ?? !done
            const finishedCount = group.steps.filter(finished).length
            const steps = visible(group.steps)
            if (!steps.length && onlyOpen) return null
            return (
              <div key={phaseKey} className="border-b border-border">
                <button
                  type="button"
                  aria-expanded={expanded}
                  className="flex w-full min-w-0 items-center gap-2.5 px-1 py-2 text-left hover:bg-accent/40"
                  onClick={() =>
                    setOpenPhases({ ...openPhases, [phaseKey]: !expanded })
                  }
                >
                  <span
                    className={cn(
                      "grid size-4 shrink-0 place-items-center rounded-[4px] border-[1.5px]",
                      done
                        ? "border-chart-2 bg-chart-2 text-background"
                        : finishedCount
                          ? "border-chart-5"
                          : "border-muted-foreground/60"
                    )}
                  >
                    {done ? (
                      <Check
                        aria-hidden="true"
                        className="size-2.5"
                        strokeWidth={4}
                      />
                    ) : null}
                  </span>
                  <span className="shrink-0 text-[13px] font-semibold">
                    {group.phase || t("steps.noPhase")}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                    {finishedCount}/{group.steps.length}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                    {phaseSummaries.get(group.phase) ??
                      (expanded
                        ? ""
                        : group.steps
                            .map((step) => stepTitle(step))
                            .join(" · "))}
                  </span>
                  <ChevronRight
                    aria-hidden="true"
                    className={cn(
                      "size-3.5 shrink-0 text-muted-foreground transition-transform",
                      expanded && "rotate-90"
                    )}
                  />
                </button>
                {expanded ? (
                  <ol className="mb-1 ml-6 border-t border-dashed border-border">
                    {steps.map(renderStep)}
                  </ol>
                ) : null}
              </div>
            )
          })
        ) : (
          <ol>{visible(view.steps).map(renderStep)}</ol>
        )}
      </div>
    </section>
  )
}

function StepIcon({ shown }: { shown: StepShown }) {
  const base =
    "grid size-[15px] shrink-0 place-items-center rounded-full border-[1.5px] text-[9px] font-bold"
  switch (shown) {
    case "confirmed":
      return (
        <span className={cn(base, "border-chart-2 bg-chart-2 text-background")}>
          <Check aria-hidden="true" className="size-2.5" strokeWidth={4} />
        </span>
      )
    case "awaiting":
      return <span className={cn(base, "border-primary text-primary")}>!</span>
    case "skipped":
      return (
        <span
          className={cn(
            base,
            "border-dashed border-muted-foreground/70 text-muted-foreground"
          )}
        >
          –
        </span>
      )
    case "current":
      return (
        <span className={cn(base, "border-chart-5")}>
          <span className="size-1.5 animate-pulse rounded-full bg-chart-5" />
        </span>
      )
    default:
      return <span className={cn(base, "border-muted-foreground/60")} />
  }
}

/** 跳过要写一句理由（可空）：回车确认，Esc 取消。 */
function SkipReason({
  placeholder,
  onDone,
}: {
  placeholder: string
  onDone: (reason: string | null) => void
}) {
  const [text, setText] = useState("")
  return (
    <div className="pb-2 pl-14 pr-1">
      <Input
        autoFocus
        value={text}
        placeholder={placeholder}
        aria-label={placeholder}
        className="h-7 text-xs"
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") onDone(null)
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault()
            onDone(text.trim())
          }
        }}
      />
    </div>
  )
}
