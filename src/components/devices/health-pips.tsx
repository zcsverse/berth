"use client"

import {
  levelPipsCount,
  levelToneClass,
  type HealthLevel,
} from "@/components/devices/device-health"
import { cn } from "@/lib/utils"

const PIP_HEIGHTS = ["h-1", "h-1.5", "h-2", "h-2.5"] as const

interface HealthPipsProps {
  level: HealthLevel
  label?: string
  className?: string
}

/**
 * 1~4 格递增柱状健康信号条：与颜色双重编码，不依赖单一颜色辨识负载等级。
 */
export function HealthPips({ level, label, className }: HealthPipsProps) {
  const lit = levelPipsCount(level)

  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 text-[11px] font-medium",
        levelToneClass(level),
        className
      )}
    >
      {lit > 0 && (
        <span
          aria-hidden="true"
          className="inline-flex h-2.5 items-end gap-[1.5px]"
        >
          {PIP_HEIGHTS.map((heightClass, idx) => (
            <span
              key={heightClass}
              className={cn(
                "w-[3px] rounded-[1px] bg-current",
                heightClass,
                idx < lit ? "opacity-100" : "opacity-25"
              )}
            />
          ))}
        </span>
      )}
      {label && <span>{label}</span>}
    </span>
  )
}
