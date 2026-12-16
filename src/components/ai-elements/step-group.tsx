"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import {
  AlertCircle,
  Brain,
  Check,
  ChevronRight,
  FileCode2,
  Loader2,
  Terminal,
} from "lucide-react"
import type { GroupLogLine } from "@/lib/agent/berth-group"
import { cn } from "@/lib/utils"

/** 单轮回复修改的文件摘要。 */
export interface StepFileChange {
  path: string
  status: "added" | "modified" | "deleted"
  added?: number | null
  removed?: number | null
}

/**
 * 紧凑单行可折叠步骤条：
 * 将单轮回复中的思考过程（thinking）、工具调用、命令输出、报错与文件变更收拢成单行；
 * 运行中带脉冲状态显示当前执行步骤，完成后默认折叠，点击展开查看每步详情。
 */
export function StepGroup({
  steps,
  files,
  running = false,
  defaultOpen = false,
  onOpenFile,
  className,
}: {
  steps: readonly GroupLogLine[]
  files?: readonly StepFileChange[]
  running?: boolean
  defaultOpen?: boolean
  onOpenFile?: (path: string) => void
  className?: string
}) {
  const t = useTranslations("BerthTasks.threads.stepGroup")
  const [open, setOpen] = useState(defaultOpen)

  const totalSteps = steps.length + (files?.length ? 1 : 0)
  if (totalSteps === 0 && !running) return null

  const latestStep = steps[steps.length - 1]
  const hasError = steps.some((line) => line.error)

  const summaryText = running
    ? latestStep?.text || t("running")
    : t("completed", { count: Math.max(steps.length, files?.length ?? 0) })

  return (
    <div
      data-slot="step-group"
      className={cn(
        "rounded-lg border border-border/50 bg-muted/25 text-xs",
        hasError && !running && "border-destructive/30",
        className
      )}
    >
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full items-center gap-2 px-2.5 py-1.5 text-left text-muted-foreground transition-colors hover:text-foreground"
      >
        {running ? (
          <Loader2
            aria-hidden="true"
            className="size-3 shrink-0 animate-spin text-primary"
          />
        ) : hasError ? (
          <AlertCircle
            aria-hidden="true"
            className="size-3 shrink-0 text-destructive"
          />
        ) : (
          <Check aria-hidden="true" className="size-3 shrink-0 text-chart-2" />
        )}
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-[11px]",
            running && "animate-pulse text-foreground"
          )}
        >
          {summaryText}
        </span>
        {files && files.length > 0 ? (
          <span className="shrink-0 font-mono text-[10px] text-muted-foreground/80">
            {t("filesChanged", { count: files.length })}
          </span>
        ) : null}
        <ChevronRight
          aria-hidden="true"
          className={cn(
            "size-3 shrink-0 transition-transform",
            open && "rotate-90"
          )}
        />
      </button>

      {open ? (
        <div className="space-y-1 border-t border-border/40 px-2.5 py-2">
          {steps.map((line, index) => (
            <div
              key={index}
              className={cn(
                "flex items-start gap-1.5 font-mono text-[11px] leading-relaxed",
                line.error
                  ? "text-destructive"
                  : line.thinking
                    ? "text-muted-foreground/80 italic"
                    : "text-muted-foreground"
              )}
            >
              {line.error ? (
                <AlertCircle
                  aria-hidden="true"
                  className="mt-0.5 size-3 shrink-0"
                />
              ) : line.thinking ? (
                <Brain aria-hidden="true" className="mt-0.5 size-3 shrink-0" />
              ) : (
                <Terminal
                  aria-hidden="true"
                  className="mt-0.5 size-3 shrink-0"
                />
              )}
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                {line.text}
              </span>
            </div>
          ))}

          {files && files.length > 0 ? (
            <div className="space-y-0.5 border-t border-border/40 pt-1.5">
              {files.map((file) => (
                <div
                  key={file.path}
                  className="flex items-center gap-1.5 font-mono text-[11px]"
                >
                  <FileCode2
                    aria-hidden="true"
                    className="size-3 shrink-0 text-muted-foreground"
                  />
                  {onOpenFile ? (
                    <button
                      type="button"
                      onClick={() => onOpenFile(file.path)}
                      className="min-w-0 flex-1 truncate text-left text-foreground hover:underline"
                    >
                      {file.path}
                    </button>
                  ) : (
                    <span className="min-w-0 flex-1 truncate text-foreground">
                      {file.path}
                    </span>
                  )}
                  {file.added != null || file.removed != null ? (
                    <span className="shrink-0 tabular-nums text-[10px]">
                      {file.added ? (
                        <span className="text-chart-2">+{file.added}</span>
                      ) : null}
                      {file.removed ? (
                        <span className="ml-1 text-destructive">
                          -{file.removed}
                        </span>
                      ) : null}
                    </span>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
