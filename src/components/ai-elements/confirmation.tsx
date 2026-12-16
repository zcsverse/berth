"use client"

import { useState } from "react"
import { useTranslations } from "next-intl"
import { ShieldAlert } from "lucide-react"
import { Button } from "@/components/ui/button"
import { cn } from "@/lib/utils"

/** 单条权限审批可选项（与 ACP `session/request_permission` 选项同形）。 */
export interface ConfirmationOption {
  id: string
  name: string
  kind: string
}

/** 从工具调用原始 `input` 中提取一行可读摘要（优先命令 / 路径 / 查询）。 */
function summarizeInput(input: unknown): string | null {
  if (input == null) return null
  if (typeof input === "string") {
    const trimmed = input.trim()
    return trimmed || null
  }
  if (typeof input === "object" && !Array.isArray(input)) {
    const record = input as Record<string, unknown>
    const priorityKeys = [
      "command",
      "cmd",
      "file_path",
      "filePath",
      "path",
      "url",
      "pattern",
      "query",
    ]
    for (const key of priorityKeys) {
      const value = record[key]
      if (typeof value === "string" && value.trim()) {
        return value.trim()
      }
    }
    try {
      const json = JSON.stringify(record)
      return json === "{}" ? null : json
    } catch {
      return null
    }
  }
  return String(input)
}

function optionVariant(kind: string): "default" | "secondary" | "outline" {
  const lower = kind.toLowerCase()
  if (
    lower.includes("reject") ||
    lower.includes("deny") ||
    lower.includes("cancel")
  ) {
    return "outline"
  }
  if (lower.includes("always")) {
    return "secondary"
  }
  return "default"
}

/**
 * 内联权限审批操作条：
 * 嵌在消息流底部，清晰展示工具名、待审批命令/文件路径与「允许一次 / 始终允许 / 拒绝」操作按钮。
 */
export function Confirmation({
  toolName,
  input,
  options,
  onSelect,
  disabled = false,
  className,
}: {
  toolName: string
  input?: unknown
  options?: readonly ConfirmationOption[]
  onSelect: (optionId: string | null) => void | Promise<void>
  disabled?: boolean
  className?: string
}) {
  const t = useTranslations("BerthTasks.threads.confirmation")
  const [submitting, setSubmitting] = useState(false)
  const detail = summarizeInput(input)

  const handleChoose = async (optionId: string | null) => {
    if (disabled || submitting) return
    setSubmitting(true)
    try {
      await onSelect(optionId)
    } finally {
      setSubmitting(false)
    }
  }

  const effectiveOptions: readonly ConfirmationOption[] =
    options && options.length > 0
      ? options
      : [
          { id: "allow_once", name: t("allowOnce"), kind: "allow_once" },
          { id: "allow_always", name: t("allowAlways"), kind: "allow_always" },
        ]

  const hasExplicitReject = effectiveOptions.some((opt) => {
    const lower = opt.kind.toLowerCase()
    return (
      lower.includes("reject") ||
      lower.includes("deny") ||
      lower.includes("cancel")
    )
  })

  return (
    <div
      data-slot="confirmation"
      role="region"
      aria-label={toolName}
      className={cn(
        "rounded-xl border border-amber-500/40 bg-amber-500/5 px-3.5 py-2.5 text-xs",
        className
      )}
    >
      <div className="flex items-start gap-2">
        <ShieldAlert
          aria-hidden="true"
          className="mt-0.5 size-3.5 shrink-0 text-amber-500"
        />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="font-medium text-foreground">{toolName}</div>
          {detail ? (
            <pre className="max-h-28 overflow-auto rounded-md bg-muted/60 px-2.5 py-1.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap break-all text-muted-foreground">
              {detail}
            </pre>
          ) : null}
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {effectiveOptions.map((opt) => (
              <Button
                key={opt.id}
                type="button"
                size="sm"
                variant={optionVariant(opt.kind)}
                disabled={disabled || submitting}
                onClick={() => void handleChoose(opt.id)}
                className="h-6 rounded-md px-2.5 text-[11px]"
              >
                {opt.name}
              </Button>
            ))}
            {!hasExplicitReject ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={disabled || submitting}
                onClick={() => void handleChoose(null)}
                className="h-6 rounded-md px-2.5 text-[11px] text-muted-foreground hover:text-destructive"
              >
                {t("reject")}
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    </div>
  )
}
