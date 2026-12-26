"use client"

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type ReactNode,
} from "react"
import { createPortal } from "react-dom"
import { Ellipsis, type LucideIcon } from "lucide-react"
import { useTranslations } from "next-intl"
import { create } from "zustand"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { cn } from "@/lib/utils"

/** 顶栏最多直接显示这么多个操作，其余收进「更多」。 */
const MAX_VISIBLE_ACTIONS = 3

interface HeaderAction {
  id: string
  icon: LucideIcon
  label: string
  disabled?: boolean
  run: () => void
  menu?: readonly HeaderMenuItem[]
}

/** 顶栏菜单里的一项。 */
export type HeaderMenuItem = Omit<HeaderAction, "menu">

/**
 * Sidebar header contract. The shell (`Sidebar`) owns the header row; a view
 * body describes what belongs in it and stays the owner of its own state:
 *
 *   <SidebarHeaderTabs tabs={…} value={…} onChange={…} />
 *   <SidebarHeaderActions><SidebarHeaderButton … /></SidebarHeaderActions>
 *
 * Both render through a portal into the header, so a view never lifts state
 * into a store just to show a control up there. 顶栏的操作可能来自几处（项目列表与下方面板），
 * 所以各按钮挂载时在这里登记，按登记先后决定直接显示还是进「更多」。
 */
const useHeaderSlots = create<{
  tabsEl: HTMLElement | null
  actionsEl: HTMLElement | null
  hasTabs: boolean
  actions: HeaderAction[]
}>(() => ({ tabsEl: null, actionsEl: null, hasTabs: false, actions: [] }))

const setTabsEl = (tabsEl: HTMLElement | null) =>
  useHeaderSlots.setState({ tabsEl })
const setActionsEl = (actionsEl: HTMLElement | null) =>
  useHeaderSlots.setState({ actionsEl })

export function SidebarHeader({
  title,
  reserve,
  mobile,
}: {
  /** 视图名：只给读屏用，不显示。 */
  title: ReactNode
  /** Width of the window-chrome overlay to clear; 0/undefined = none. */
  reserve?: number
  mobile?: boolean
}) {
  const hasTabs = useHeaderSlots((s) => s.hasTabs)
  return (
    <div
      className={cn(
        "flex h-10 shrink-0 items-center gap-1.5 pr-2",
        // 桌面上与活动栏顶部连成一条，不画底线
        mobile ? "border-b border-border pl-4" : "pl-2"
      )}
    >
      {!mobile && (
        <div
          data-berth-drag-region
          className="h-full shrink-0"
          style={{ width: reserve }}
        />
      )}
      {hasTabs ? null : <h2 className="sr-only">{title}</h2>}
      <div
        ref={setTabsEl}
        data-berth-drag-region
        className={cn(
          "flex h-full min-w-0 flex-1 items-center",
          // 左上角没有窗口按钮、也没有标签时，操作靠左，空白留在右边
          !mobile && !reserve && !hasTabs && "order-last"
        )}
      />
      <div ref={setActionsEl} className="flex shrink-0 items-center gap-0.5" />
      <HeaderOverflow />
    </div>
  )
}

/** 放不下的操作；自带菜单的摊平放进来。 */
function HeaderOverflow() {
  const t = useTranslations("Folder.sidebar")
  const actions = useHeaderSlots((s) => s.actions)
  if (actions.length <= MAX_VISIBLE_ACTIONS) return null
  return (
    <HeaderMenu
      icon={Ellipsis}
      label={t("moreActions")}
      items={actions
        .slice(MAX_VISIBLE_ACTIONS)
        .flatMap((action) => action.menu ?? [action])}
    />
  )
}

function HeaderMenu({
  icon: Icon,
  label,
  items,
}: {
  icon: LucideIcon
  label: string
  items: readonly HeaderMenuItem[]
}) {
  const picked = useRef<(() => void) | null>(null)
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="ghost"
          size="icon"
          className="h-6 w-6 shrink-0 text-muted-foreground"
          title={label}
          aria-label={label}
        >
          <Icon aria-hidden="true" className="h-3.5 w-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="w-auto"
        // 菜单收起后才执行：有的操作会聚焦输入框，菜单还开着时焦点会被它抢回去
        onCloseAutoFocus={(event) => {
          const run = picked.current
          if (!run) return
          picked.current = null
          event.preventDefault()
          run()
        }}
      >
        {items.map((item) => (
          <DropdownMenuItem
            key={item.id}
            disabled={item.disabled}
            onSelect={() => {
              picked.current = item.run
            }}
          >
            <item.icon aria-hidden="true" />
            {item.label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** 单色图标（data URL）：用作遮罩、填当前文字色，随主题与选中态变色。 */
export function MaskIcon({
  src,
  className,
}: {
  src: string
  className?: string
}) {
  return (
    <span
      aria-hidden="true"
      className={cn("bg-current", className)}
      style={{
        maskImage: `url("${src}")`,
        maskSize: "contain",
        maskRepeat: "no-repeat",
        maskPosition: "center",
      }}
    />
  )
}

export interface SidebarTab<T extends string> {
  id: T
  label: string
  /** 内置图标，或插件声明的 data URL。 */
  icon?: LucideIcon | string
}

/** 图标标签，名称在悬停提示里。插件可以不给图标：有一个没有，整组就都显示文字。 */
export function SidebarIconTabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
}: {
  tabs: readonly SidebarTab<T>[]
  value: T
  onChange: (id: T) => void
  label?: string
}) {
  const iconOnly = tabs.every((tab) => tab.icon)
  return (
    <div
      role="tablist"
      aria-label={label}
      className="no-scrollbar flex min-w-0 items-center gap-0.5 overflow-x-auto"
    >
      {tabs.map(({ id, label, icon: Icon }) => (
        <button
          key={id}
          type="button"
          role="tab"
          aria-selected={value === id}
          aria-label={label}
          title={label}
          onClick={() => onChange(id)}
          className={cn(
            "flex h-7 shrink-0 items-center justify-center rounded-md text-xs whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
            iconOnly ? "w-8" : "px-2",
            value === id
              ? "bg-primary/12 text-primary"
              : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground"
          )}
        >
          {!iconOnly || !Icon ? (
            label
          ) : typeof Icon === "string" ? (
            <MaskIcon src={Icon} className="size-4" />
          ) : (
            <Icon aria-hidden="true" className="size-4" />
          )}
        </button>
      ))}
    </div>
  )
}

export function SidebarHeaderTabs<T extends string>(props: {
  tabs: readonly SidebarTab<T>[]
  value: T
  onChange: (id: T) => void
}) {
  const el = useHeaderSlots((s) => s.tabsEl)
  useLayoutEffect(() => {
    useHeaderSlots.setState({ hasTabs: true })
    return () => useHeaderSlots.setState({ hasTabs: false })
  }, [])
  return el ? createPortal(<SidebarIconTabs {...props} />, el) : null
}

export function SidebarHeaderActions({ children }: { children: ReactNode }) {
  const el = useHeaderSlots((s) => s.actionsEl)
  return el ? createPortal(children, el) : null
}

export function SidebarHeaderButton({
  icon: Icon,
  label,
  onClick,
  disabled,
  spinning,
  active,
  menu,
}: {
  icon: LucideIcon
  label: string
  onClick?: () => void
  disabled?: boolean
  /** 进行中：图标转圈 */
  spinning?: boolean
  /** 当前入口对应面板处于激活态 */
  active?: boolean
  /** 点开是菜单而不是直接执行；须是稳定引用。 */
  menu?: readonly HeaderMenuItem[]
}) {
  const id = useId()
  const latestClick = useRef(onClick)
  useEffect(() => {
    latestClick.current = onClick
  })
  // 登记位置只由挂载先后决定；名称、可用状态变了原位更新
  useLayoutEffect(() => {
    const action: HeaderAction = {
      id,
      icon: Icon,
      label,
      disabled,
      run: () => latestClick.current?.(),
      menu,
    }
    useHeaderSlots.setState(({ actions }) => ({
      actions: actions.some((item) => item.id === id)
        ? actions.map((item) => (item.id === id ? action : item))
        : [...actions, action],
    }))
  }, [id, Icon, label, disabled, menu])
  useLayoutEffect(
    () => () =>
      useHeaderSlots.setState(({ actions }) => ({
        actions: actions.filter((item) => item.id !== id),
      })),
    [id]
  )
  const overflowed = useHeaderSlots(
    (s) => s.actions.findIndex((item) => item.id === id) >= MAX_VISIBLE_ACTIONS
  )
  if (overflowed) return null
  if (menu) return <HeaderMenu icon={Icon} label={label} items={menu} />
  return (
    <Button
      variant="ghost"
      size="icon"
      className={cn(
        "h-6 w-6 shrink-0 text-muted-foreground",
        active && "bg-accent text-accent-foreground"
      )}
      onClick={onClick}
      disabled={disabled}
      title={label}
      aria-label={label}
      aria-pressed={active}
    >
      <Icon
        aria-hidden="true"
        className={spinning ? "h-3.5 w-3.5 animate-spin" : "h-3.5 w-3.5"}
      />
    </Button>
  )
}
