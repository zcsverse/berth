"use client"

import {
  BookOpen,
  Bot,
  Code,
  FlaskConical,
  Globe,
  GraduationCap,
  Layers,
  type LucideIcon,
  Package,
  PanelsTopLeft,
  PenLine,
  Presentation,
  Search,
  Server,
  ShieldCheck,
  Sparkles,
  Target,
  UserRound,
  Users,
  Wrench,
} from "lucide-react"
import { useTranslations } from "next-intl"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { cn } from "@/lib/utils"

/** 专家图标（`experts/<id>.json` 的 `avatar`）：宿主原样存，这里解释。认不得的值（含旧的形状头像）当没设。 */
export interface ExpertAvatarValue {
  icon: string
}

const ICONS: Record<string, LucideIcon> = {
  code: Code,
  layers: Layers,
  server: Server,
  layout: PanelsTopLeft,
  flask: FlaskConical,
  shield: ShieldCheck,
  wrench: Wrench,
  package: Package,
  globe: Globe,
  search: Search,
  target: Target,
  pen: PenLine,
  slides: Presentation,
  book: BookOpen,
  cap: GraduationCap,
  users: Users,
  bot: Bot,
  spark: Sparkles,
}

/** 专家选的图标 id；没设或认不得为 null。 */
function iconOf(value: unknown): string | null {
  const icon = (value as Partial<ExpertAvatarValue> | null | undefined)?.icon
  return typeof icon === "string" && Object.keys(ICONS).includes(icon)
    ? icon
    : null
}

/** 单色线条图标，颜色跟随文字；没设的用人形。 */
export function ExpertIcon({
  avatar,
  className,
}: {
  avatar: unknown
  className?: string
}) {
  const icon = iconOf(avatar)
  const Icon = icon ? ICONS[icon] : UserRound
  return (
    <Icon
      aria-hidden="true"
      data-expert-icon={icon ?? "default"}
      strokeWidth={1.75}
      className={cn("size-4 shrink-0", className)}
    />
  )
}

/** 专家编辑器名字旁的图标按钮：点开换一个。 */
export function ExpertAvatarPicker({
  value,
  onChange,
}: {
  value: unknown
  onChange: (avatar: ExpertAvatarValue | undefined) => void
}) {
  const t = useTranslations("ExpertsSettings")
  const current = iconOf(value)
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={t("icon")}
          title={t("icon")}
          className="flex size-9 shrink-0 items-center justify-center rounded-md border border-border/60 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          <ExpertIcon avatar={value} />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-auto p-2">
        <div className="grid grid-cols-7 gap-1">
          {[null, ...Object.keys(ICONS)].map((icon) => (
            <button
              key={icon ?? "default"}
              type="button"
              aria-label={icon ?? t("iconDefault")}
              aria-pressed={current === icon}
              onClick={() => onChange(icon ? { icon } : undefined)}
              className={cn(
                "flex size-8 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground",
                current === icon && "bg-accent text-foreground"
              )}
            >
              <ExpertIcon avatar={icon ? { icon } : undefined} />
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  )
}
