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
    if (trimmed.startsWith("{")) {
      try {
        return summarizeInput(JSON.parse(trimmed))
      } catch {
        // 被截断的 JSON：原样显示
      }
    }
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
      // 适配器把整个输入放进一句话里（如 Pi 的确认框）
      "message",
    ]
    for (const key of priorityKeys) {
      const value = record[key]
      if (typeof value === "string" && value.trim()) {
        return key === "message" ? summarizeInput(value) : value.trim()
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

  /** 适配器给的选项名各写各的（Yes / Allow…）：同一种只有一个时用统一说法，有多个时名字才是区别。 */
  const optionName = (option: ConfirmationOption) => {
    const said = {
      allow_once: t("allowOnce"),
      allow_always: t("allowAlways"),
      reject_once: t("reject"),
    }[option.kind]
    const same = effectiveOptions.filter((item) => item.kind === option.kind)
    return said && same.length === 1 ? said : option.name
  }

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
                {optionName(opt)}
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
