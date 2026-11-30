import {
  type BerthIdeaVersion,
  type BerthTaskStepView,
  type BerthTaskView,
  type BerthTaskSummary,
} from "@/lib/agent/berth-tasks"

/** 主项目所在的群（与 `berth-project-core` 的 `MAIN_GROUP` 一致）。 */
export const MAIN_GROUP = "main"

export type TaskRunState = BerthTaskView["state"]

/** 状态色：列表色点、进度线与详情头部共用。 */
export const TASK_STATE_COLOR: Record<TaskRunState, string> = {
  idea: "bg-amber-500",
  planning: "bg-muted-foreground/50",
  running: "bg-sky-500",
  merged: "bg-violet-500",
  completed: "bg-emerald-500",
}

/** 步骤进度：跳过的不算；有提交的算做完，用户确认过的另计。没有步骤时为 null。 */
export function stepProgress(
  view: Pick<BerthTaskView, "steps">
): { done: number; confirmed: number; total: number } | null {
  const steps = view.steps.filter((step) => step.status !== "已跳过")
  if (steps.length === 0) return null
  return {
    done: steps.filter((step) => step.checked || step.state !== "todo").length,
    confirmed: steps.filter((step) => step.status === "已确认").length,
    total: steps.length,
  }
}

/** 一步的显示状态：用户判定优先，其次是提交。 */
export type StepShown =
  | "confirmed"
  | "skipped"
  | "awaiting"
  | "current"
  | "todo"

export function stepShown(
  step: BerthTaskStepView,
  currentStep: string | null
): StepShown {
  if (step.status === "已确认") return "confirmed"
  if (step.status === "已跳过") return "skipped"
  if (step.checked || step.state !== "todo") return "awaiting"
  return step.id != null && step.id === currentStep ? "current" : "todo"
}

/** 短标题；旧步骤没有就取「做什么」的第一句。 */
export function stepTitle(step: Pick<BerthTaskStepView, "title" | "text">) {
  if (step.title?.trim()) return step.title.trim()
  return step.text.split(/[。；;\n]/)[0].trim() || step.text
}

/** 相邻同名阶段的步骤成一组；没写阶段的各自独立成一组（名字为空）。 */
export function phasesOf<T extends { phase?: string }>(
  steps: T[]
): { phase: string; steps: T[] }[] {
  const groups: { phase: string; steps: T[] }[] = []
  for (const step of steps) {
    const phase = step.phase?.trim() ?? ""
    const last = groups[groups.length - 1]
    if (last && last.phase === phase) last.steps.push(step)
    else groups.push({ phase, steps: [step] })
  }
  return groups
}

/** 有派生视图用它；还没读到时按任务摘要的状态近似。 */
export function taskRunState(
  task: Pick<BerthTaskSummary, "status">,
  view: BerthTaskView | undefined
): TaskRunState {
  if (view) return view.state
  if (task.status === "completed") return "completed"
  if (task.status === "idea") return "idea"
  return task.status === "in_progress" ? "running" : "planning"
}

/** 计划写全了（每步都有短标题、做什么、改哪里、怎么验证，且不是占位），等用户确认开工。 */
export function planReady(view: Pick<BerthTaskView, "steps">): boolean {
  const steps = view.steps.filter((step) => step.status !== "已跳过")
  const filled = (value?: string) =>
    Boolean(value?.trim()) && !value!.includes("待补充")
  return (
    steps.length > 0 &&
    steps.every(
      (step) =>
        filled(step.title) &&
        filled(step.text) &&
        filled(step.change) &&
        filled(step.verify)
    )
  )
}

function trimSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/, "") : path
}

export function samePath(a: string, b: string): boolean {
  return trimSlash(a) === trimSlash(b)
}

/** 单文件任务（空间目录 `tasks/<name>.md`）可在任务页编辑；旧任务的 prd.md 只读。 */
export function isFileTask(view: Pick<BerthTaskView, "prd">): boolean {
  return /\.md$/.test(view.prd) && !/[\\/]prd\.md$/.test(view.prd)
}

/** 正文按 `## 标题` 切成小节（标题前的内容不算）；顺序与正文一致。 */
export function sectionsOf(
  body: string
): { heading: string; content: string }[] {
  const out: { heading: string; content: string }[] = []
  for (const line of body.split("\n")) {
    if (line.startsWith("## "))
      out.push({ heading: line.slice(3).trim(), content: "" })
    else if (out.length) out[out.length - 1].content += `${line}\n`
  }
  return out.map((section) => ({ ...section, content: section.content.trim() }))
}

/** `## <heading>` 一节的内容；没有这一节时为 null。 */
export function sectionOf(body: string, heading: string): string | null {
  return (
    sectionsOf(body).find((section) => section.heading === heading)?.content ??
    null
  )
}

/** 换掉 `## <heading>` 一节的内容（与后端 `replace_section` 同规则）；没有这一节就加在最前面。 */
export function replaceSection(body: string, heading: string, content: string) {
  const lines = body.trim().split("\n")
  const block = `## ${heading}\n\n${content.trim()}`
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`)
  if (start < 0) return `${block}\n\n${lines.join("\n")}`.trim()
  const offset = lines
    .slice(start + 1)
    .findIndex((line) => line.startsWith("## "))
  const end = offset < 0 ? lines.length : start + 1 + offset
  return [
    lines.slice(0, start).join("\n").trim(),
    block,
    lines.slice(end).join("\n").trim(),
  ]
    .filter(Boolean)
    .join("\n\n")
}

/** `- 键：值` 列表行（现状、完成总结、阶段小结用）；值为空的跳过。 */
export function keyedLines(
  content: string | null
): { key: string; value: string }[] {
  if (!content) return []
  return content
    .split("\n")
    .map((line) => line.replace(/^\s*[-*]\s*/, "").trim())
    .map((line) => {
      const at = line.search(/[：:]/)
      return at < 0
        ? { key: "", value: line }
        : { key: line.slice(0, at).trim(), value: line.slice(at + 1).trim() }
    })
    .filter((item) => item.value)
}

/** 想法按空行分段。 */
export function paragraphsOf(text: string): string[] {
  return text
    .split(/\n\s*\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
}

/** 每一段最早出现在第几版（没有历史时都算第 1 版）。 */
export function paragraphVersions(
  text: string,
  history: BerthIdeaVersion[]
): { text: string; v: number }[] {
  return paragraphsOf(text).map((paragraph) => ({
    text: paragraph,
    v:
      history.find((version) => paragraphsOf(version.text).includes(paragraph))
        ?.v ?? (history[history.length - 1]?.v ?? 0) + 1,
  }))
}
