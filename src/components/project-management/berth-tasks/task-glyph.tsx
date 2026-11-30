import type { TaskRunState } from "./task-state"

/**
 * 事项的状态图标，一眼看出走到哪：想法是虚线圈，规划是空心圈，进行中按步骤进度填充，完成是实心勾，放弃带斜线。
 * 颜色用主题里的图表色（`--chart-*`），随亮暗主题变。
 */
export function TaskGlyph({
  state,
  abandoned = false,
  progress,
  className = "size-4",
}: {
  state: TaskRunState
  abandoned?: boolean
  progress?: { done: number; total: number } | null
  className?: string
}) {
  const ring = (color: string, dashed = false) => (
    <circle
      cx="8"
      cy="8"
      r="6.25"
      fill="none"
      stroke={color}
      strokeWidth="1.5"
      strokeDasharray={dashed ? "2.4 2" : undefined}
    />
  )
  let body
  if (state === "completed" && abandoned) {
    body = (
      <>
        {ring("var(--muted-foreground)")}
        <path
          d="M5 11 11 5"
          stroke="var(--muted-foreground)"
          strokeWidth="1.5"
        />
      </>
    )
  } else if (state === "completed" || state === "merged") {
    body = (
      <>
        <circle cx="8" cy="8" r="7" fill="var(--chart-2)" />
        <path
          d="m4.8 8.2 2.2 2.2 4.2-4.6"
          fill="none"
          stroke="var(--background)"
          strokeWidth="1.8"
          strokeLinecap="round"
        />
      </>
    )
  } else if (state === "running") {
    const ratio =
      progress && progress.total ? progress.done / progress.total : 0
    body = (
      <>
        {ring("var(--chart-5)")}
        {ratio >= 1 ? (
          <circle cx="8" cy="8" r="5" fill="var(--chart-5)" />
        ) : ratio > 0 ? (
          <path d={pie(ratio)} fill="var(--chart-5)" />
        ) : null}
      </>
    )
  } else if (state === "idea") {
    body = ring("var(--chart-3)", true)
  } else {
    body = ring("var(--muted-foreground)")
  }
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden="true"
      className={`shrink-0 ${className}`}
    >
      {body}
    </svg>
  )
}

/** 从 12 点顺时针、半径 5 的扇形。 */
function pie(ratio: number) {
  const angle = ratio * 2 * Math.PI
  const x = 8 + 5 * Math.sin(angle)
  const y = 8 - 5 * Math.cos(angle)
  const large = ratio > 0.5 ? 1 : 0
  return `M8 8V3A5 5 0 ${large} 1 ${x.toFixed(2)} ${y.toFixed(2)}Z`
}
