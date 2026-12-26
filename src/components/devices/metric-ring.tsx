import type { ReactNode } from "react"
import {
  levelOf,
  type MetricThresholds,
} from "@/components/devices/device-health"
import { cn } from "@/lib/utils"

const RADIUS = 43
const LENGTH = 2 * Math.PI * RADIUS

/** 圆盘：平时用自己的颜色，偏高变黄、严重变红。数字由调用方放进来。 */
export function MetricRing({
  percent,
  thresholds,
  color,
  title,
  className,
  strokeWidth = 9,
  children,
}: {
  percent: number
  thresholds: MetricThresholds
  color: string
  title: string
  className?: string
  strokeWidth?: number
  children?: ReactNode
}) {
  const level = levelOf(percent, thresholds)
  return (
    <span
      role="img"
      aria-label={title}
      title={title}
      className={cn(
        "relative grid shrink-0 place-items-center",
        level === "critical"
          ? "text-destructive"
          : level === "ok"
            ? color
            : "text-warning",
        className
      )}
    >
      <svg
        viewBox="0 0 100 100"
        aria-hidden
        className="absolute inset-0 size-full -rotate-90"
        fill="none"
        stroke="currentColor"
        strokeWidth={strokeWidth}
        strokeLinecap="round"
      >
        <circle cx="50" cy="50" r={RADIUS} opacity={0.18} />
        {percent > 0 ? (
          <circle
            cx="50"
            cy="50"
            r={RADIUS}
            strokeDasharray={`${(Math.min(100, percent) / 100) * LENGTH} ${LENGTH}`}
            className="transition-[stroke-dasharray] duration-500 motion-reduce:transition-none"
          />
        ) : null}
      </svg>
      {children}
    </span>
  )
}
