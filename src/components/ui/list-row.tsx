"use client"

import type { MouseEvent } from "react"
import { MoreHorizontal, type LucideIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { cn } from "@/lib/utils"

/**
 * 侧栏列表行的共用样式：项目、成员、会话、文件树、变更、提交记录同一套。
 * 行本身是 `group/row`，右侧平时放状态，悬停 / 键盘聚焦 / 菜单打开时换成操作；触屏没有悬停，两样都显示。
 * 行高 28px、图标 16px 用 rem 定值：`h-7` / `size-4` 会被全局紧凑系数缩到 0.92。
 */
export function listRowClass(selected: boolean, className?: string) {
  return cn(
    "group/row relative flex h-[1.75rem] w-full min-w-0 cursor-pointer items-center rounded-md text-left text-[0.8125rem] outline-none",
    "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
    selected
      ? "bg-primary/14 font-medium text-sidebar-foreground dark:bg-primary/18"
      : "text-sidebar-foreground/80 hover:bg-sidebar-foreground/6 hover:text-sidebar-foreground",
    className
  )
}

/** 行内的主按钮：占满操作之外的宽度，聚焦框画在它自己上。 */
export const LIST_ROW_MAIN =
  "flex h-full min-w-0 flex-1 items-center gap-2 rounded-md pr-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"

/** 有操作的行右侧的状态：操作出现时让位。 */
export const LIST_ROW_STATUS =
  "flex shrink-0 items-center pr-2 group-hover/row:hidden group-focus-visible/row:hidden group-has-focus-visible/row:hidden group-has-data-[state=open]/row:hidden"

/** 行右侧的操作区。 */
export const LIST_ROW_ACTIONS =
  "hidden shrink-0 items-center gap-0.5 pr-1 group-hover/row:flex group-focus-visible/row:flex group-has-focus-visible/row:flex has-data-[state=open]:flex [@media(hover:none)]:flex"

/** 左缩进：每层 1rem；没有展开箭头的行让出箭头的位置，图标与同级对齐。 */
export function listRowIndent(level: number, chevron = false) {
  return `${0.5 + level + (chevron ? 0 : 1.25)}rem`
}

/** 行尾的小图标按钮。 */
export function RowAction({
  icon: Icon,
  label,
  onClick,
  disabled,
  className,
  ...props
}: {
  icon: LucideIcon
  label: string
  onClick: (event: MouseEvent<HTMLButtonElement>) => void
  disabled?: boolean
  className?: string
  tabIndex?: number
  "aria-haspopup"?: "menu"
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation()
        onClick(event)
      }}
      className={cn(
        "grid size-5 shrink-0 cursor-pointer place-items-center rounded text-muted-foreground outline-none hover:bg-sidebar-foreground/10 hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40",
        className
      )}
      {...props}
    >
      <Icon aria-hidden className="size-3.5" />
    </button>
  )
}

/** ⋯：打开这一行的右键菜单（向外层 `ContextMenuTrigger` 派发同一个事件，菜单只有一份）。 */
export function RowMore({ tabIndex }: { tabIndex?: number }) {
  const t = useTranslations("Folder.sidebar")
  return (
    <RowAction
      icon={MoreHorizontal}
      label={t("moreOptions")}
      aria-haspopup="menu"
      tabIndex={tabIndex}
      onClick={(event) => {
        const rect = event.currentTarget.getBoundingClientRect()
        event.currentTarget.dispatchEvent(
          new window.MouseEvent("contextmenu", {
            bubbles: true,
            cancelable: true,
            button: 2,
            clientX: rect.left,
            clientY: rect.bottom,
          })
        )
      }}
    />
  )
}

/**
 * 从中间省略：前半段按宽度截断，末尾几个字始终可见。纯 CSS，不测宽；完整文字由调用方放在行的 `title`。
 */
export function MiddleTruncate({
  text,
  className,
}: {
  text: string
  className?: string
}) {
  const chars = Array.from(text)
  // 全角字占两格，末尾少留几个
  const tail = /[\u2e80-\uffff]/.test(text) ? 5 : 10
  const cut = chars.length > tail + 4 ? chars.length - tail : chars.length
  return (
    <span
      className={cn("flex min-w-0 overflow-hidden whitespace-pre", className)}
    >
      <span className="min-w-0 overflow-hidden text-ellipsis">
        {chars.slice(0, cut).join("")}
      </span>
      {cut < chars.length ? (
        <span className="shrink-0">{chars.slice(cut).join("")}</span>
      ) : null}
    </span>
  )
}
