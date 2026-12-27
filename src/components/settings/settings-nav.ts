import { Boxes, Puzzle, SlidersHorizontal, type LucideIcon } from "lucide-react"
import { create } from "zustand"
import { useIsMobile } from "@/hooks/use-mobile"
import { isLocalDesktop } from "@/lib/platform"
import { isRemoteLiteMode, useRemoteLiteMode } from "@/lib/transport"
import type { SettingsPageId } from "@/lib/workspace/settings-tab"

/** 设置的页面（侧栏顶部页签）：「通用」合并外观与高级，侧栏列出它们的分节。 */
export type SettingsNavId = "model-providers" | "tools" | "general"

export const SETTINGS_NAV: {
  id: SettingsNavId
  labelKey: "modelProviders" | "tools" | "general"
  icon: LucideIcon
}[] = [
  { id: "model-providers", labelKey: "modelProviders", icon: Boxes },
  { id: "tools", labelKey: "tools", icon: Puzzle },
  { id: "general", labelKey: "general", icon: SlidersHorizontal },
]

/** 「通用」的分节：每页一组，侧栏点一节，中间只显示这一节。 */
export const GENERAL_SECTIONS = {
  appearance: [
    "language",
    "theme",
    "zoom",
    "font",
    "editorLanguages",
    "background",
  ],
  advanced: [
    "version",
    "remote",
    "browser",
    "git",
    "agentGuides",
    "runtime",
    "backup",
    "logs",
  ],
} as const

export type GeneralPage = keyof typeof GENERAL_SECTIONS

/** 只能在宿主桌面上用的分节（备份读写走系统文件框，密码只交给本机主界面）：远程浏览器里不列出。 */
const LOCAL_ONLY_SECTIONS: readonly string[] = ["backup", "browser"]
/** 远程轻量模式下无效的分节（壁纸与重型语言包不加载）：隐藏以精简远程设置列表。 */
const REMOTE_LITE_HIDDEN_SECTIONS: readonly string[] = [
  "background",
  "editorLanguages",
]

/** 当前环境下这一页列出的分节。 */
export function generalSections<P extends GeneralPage>(
  page: P
): readonly (typeof GENERAL_SECTIONS)[P][number][] {
  const all: readonly (typeof GENERAL_SECTIONS)[P][number][] =
    GENERAL_SECTIONS[page]
  const afterLocal = isLocalDesktop()
    ? all
    : all.filter((id) => !LOCAL_ONLY_SECTIONS.includes(id))
  return isRemoteLiteMode()
    ? afterLocal.filter((id) => !REMOTE_LITE_HIDDEN_SECTIONS.includes(id))
    : afterLocal
}

export const isGeneralPage = (page: string): page is GeneralPage =>
  page in GENERAL_SECTIONS

export function settingsNavOf(page: SettingsPageId): SettingsNavId {
  return isGeneralPage(page) ? "general" : page
}

export const useGeneralSectionStore = create<{
  section: string | null
  /** 移动端两级导航：false 时显示分组列表，true 时显示选中分节详情。 */
  mobileDetailOpen: boolean
}>(() => ({ section: null, mobileDetailOpen: false }))

/** 该页当前显示的分节：选中的分节不属于这页（如从命令面板直接打开）时取第一节。 */
export function useGeneralSection(page: GeneralPage): string {
  const section = useGeneralSectionStore((s) => s.section)
  // 订阅轻量模式变化以便切换时重新过滤列表
  useRemoteLiteMode()
  const sections: readonly string[] = generalSections(page)
  return section && sections.includes(section) ? section : sections[0]
}

/** 「通用」页里某节是否显示：桌面端只显示侧栏选中的那节；移动端进入二级详情后只显示选中的那节。 */
export function useGeneralSectionShown(page: GeneralPage) {
  const section = useGeneralSection(page)
  const mobileDetailOpen = useGeneralSectionStore((s) => s.mobileDetailOpen)
  const isMobile = useIsMobile()
  const listed: readonly string[] = generalSections(page)
  return (id: (typeof GENERAL_SECTIONS)[GeneralPage][number]) =>
    listed.includes(id) &&
    (!isMobile ? id === section : mobileDetailOpen && id === section)
}
