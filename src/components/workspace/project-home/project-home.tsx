"use client"

/**
 * 空间首页（中间栏最左的「空间」tab）：空间名 + 脉搏条，下面是需要你 → 项目与 worktree（港湾）→ 提交热力 + Token 用量。
 * 懒加载；显示过就一直挂着（见 workspace-pane-content）。
 *
 * 首页只放图与摘要，列表在侧栏（专家、待办、Git 改动、知识库笔记）。
 *
 * - `harbor.tsx`        港湾：一个泊位一个项目成员，船的状态 = 那里 Agent 的状态
 * - `commit-heatmap.tsx` 提交热力：空间各项目成员每天的提交数合计
 * - `token-usage.tsx`   Token 用量：本项目会话近 14 天按 Agent 的用量
 * - `use-home-data.ts`  各成员的最近提交
 * - `boat-layout.ts`    船的路径（取自 public/icon-animated.svg）
 * - 动画 CSS 在 `src/app/globals.css` 的 `.berth-harbor-*`
 */

import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react"
import { useFormatter, useNow, useTranslations } from "next-intl"
import { LineCounts } from "@/components/layout/git/line-counts"
import {
  useProjectPanelStore,
  useSidebarViewStore,
  type SidebarView,
} from "@/components/layout/sidebar/views"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useWorkspaceStateStore } from "@/hooks/workspace/use-workspace-state-store"
import {
  paneFolderId,
  useAllAgentPanes,
  type AgentPaneRow,
} from "@/lib/terminal/agent-panes"
import { focusTerminalTab } from "@/lib/terminal/create-and-open-primary-terminal"
import { cn } from "@/lib/utils"
import { useAppUiStore } from "@/stores/app-ui-store"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useTabStore } from "@/stores/tab-store"
import { CommitHeatmap } from "./commit-heatmap"
import { Harbor, type HarborBerth } from "./harbor"
import { TokenUsage } from "./token-usage"
import { useMemberGit, useProjectMembers } from "./use-home-data"
import {
  mainFolderId,
  memberLabel,
  projectName,
} from "@/lib/workspace/projects"

/**
 * 没有打开的 tab（或点了 tab 条的「空间」tab）时，中间工作区显示的空间首页。
 * 首页属于项目：选中哪个成员都显示主成员的首页，当前成员只在港湾里标出。
 */
export function ProjectHome({ visible = true }: { visible?: boolean } = {}) {
  const { activeFolder } = useActiveFolder()
  const main = useAppWorkspaceStore((s) =>
    activeFolder
      ? s.allFolders.find((f) => f.id === mainFolderId(activeFolder))
      : undefined
  )
  if (!activeFolder) return null
  const folder = main ?? activeFolder
  return (
    <ProjectHomeBody
      key={folder.id}
      folder={folder}
      activeId={activeFolder.id}
      visible={visible}
    />
  )
}

/** 打开侧栏的某个视图（侧栏收起时先展开）。 */
function showSidebarView(view: SidebarView) {
  useSidebarViewStore.getState().setView(view)
  if (!useAppUiStore.getState().sidebarOpen)
    useAppUiStore.getState().toggleSidebar()
}

/** Git 在项目视图的下方面板里：展开并切到变更。 */
function showGitPanel() {
  showSidebarView("projects")
  useProjectPanelStore.getState().showPanel("changes")
}

function Section({
  id,
  title,
  summary,
  action,
  children,
  className,
}: {
  id?: string
  title: string
  summary?: ReactNode
  action?: ReactNode
  children: ReactNode
  className?: string
}) {
  return (
    <section id={id} className={cn("scroll-mt-4", className)}>
      <h2 className="mb-2.5 flex items-baseline gap-2 text-xs font-medium text-muted-foreground">
        {title}
        {summary && <span className="font-normal">· {summary}</span>}
        {action && <span className="ml-auto font-normal">{action}</span>}
      </h2>
      {children}
    </section>
  )
}

const b = (chunks: ReactNode) => (
  <b className="font-semibold text-foreground">{chunks}</b>
)

/** 顶部脉搏条：一行扫完全局；点了滚到首页对应区块，或打开侧栏里的列表。 */
function Pulse({
  items,
}: {
  items: (
    | {
        key: string
        label: ReactNode
        hot?: boolean
        target?: string
        onClick?: () => void
      }
    | false
  )[]
}) {
  return (
    <div className="flex flex-wrap gap-x-3.5 gap-y-1 text-xs text-muted-foreground @2xl:ml-auto">
      {items.map(
        (item) =>
          item && (
            <button
              key={item.key}
              type="button"
              onClick={() =>
                item.onClick
                  ? item.onClick()
                  : document
                      .getElementById(item.target ?? "")
                      ?.scrollIntoView({ behavior: "smooth" })
              }
              className={cn(
                "hover:text-foreground",
                item.hot && "text-primary [&_b]:text-primary"
              )}
            >
              {item.label}
            </button>
          )
      )}
    </div>
  )
}

/** 需要你：等你处理的 Agent 和它问的话；「去处理」切到它的终端。 */
function AttentionList({
  rows,
  family,
  berths,
}: {
  rows: AgentPaneRow[]
  family: { id: number; path: string }[]
  berths: HarborBerth[]
}) {
  const t = useTranslations("ProjectHome")
  const format = useFormatter()
  const now = useNow({ updateInterval: 60_000 })
  return (
    <div className="grid gap-2">
      {rows.map(({ descriptor, since }) => {
        const berth = berths.find(
          (item) => item.folderId === paneFolderId(descriptor, family)
        )
        const context = [
          descriptor.agentId,
          berth?.name,
          format.relativeTime(new Date(since), now),
        ].filter(Boolean)
        return (
          <div
            key={descriptor.terminalId}
            className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-primary/40 bg-primary/5 px-3 py-2.5"
          >
            <span className="size-1.5 shrink-0 rounded-full bg-primary" />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[11px] text-muted-foreground">
                {context.join(" · ")}
              </div>
              <div className="line-clamp-2 text-sm">
                {descriptor.agentSignal?.notification || descriptor.title}
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                focusTerminalTab(descriptor)
                useAppUiStore.getState().setAuxPanelOpen(true)
              }}
              className="ml-auto shrink-0 rounded-md bg-primary px-2.5 py-1 text-xs text-primary-foreground hover:bg-primary/90"
            >
              {t("attention.reply")}
            </button>
          </div>
        )
      })}
    </div>
  )
}

interface GitTotals {
  files: number
  additions: number
  deletions: number
}

/** 读一个项目成员的实时未提交改动，报给首页合计（与港湾卡片共用同一条工作区流）。 */
function GitProbe({
  path,
  onChange,
}: {
  path: string
  onChange: (path: string, totals: GitTotals) => void
}) {
  const { git } = useWorkspaceStateStore(path)
  const pending = git.filter((e) => !e.path.endsWith("/"))
  const files = pending.length
  const additions = pending.reduce((n, e) => n + e.additions, 0)
  const deletions = pending.reduce((n, e) => n + e.deletions, 0)
  useEffect(
    () => onChange(path, { files, additions, deletions }),
    [path, files, additions, deletions, onChange]
  )
  return null
}

function ProjectHomeBody({
  folder,
  activeId,
  visible,
}: {
  folder: NonNullable<ReturnType<typeof useActiveFolder>["activeFolder"]>
  /** 当前选中的成员（港湾里标「当前」）。 */
  activeId: number
  /** 首页是否当前可见；隐藏时暂停 GitProbe，切回再恢复。 */
  visible: boolean
}) {
  const t = useTranslations("ProjectHome")
  const gitHeads = useAppWorkspaceStore((s) => s.gitHeads)
  const panes = useAllAgentPanes()

  const root = mainFolderId(folder)
  const family = useProjectMembers(folder)
  const familyPaths = useMemo(() => family.map((f) => f.path), [family])
  const memberGit = useMemberGit(familyPaths)
  // 未提交改动合计所有项目成员。
  const [gitTotals, setGitTotals] = useState<Map<string, GitTotals>>(
    () => new Map()
  )
  const reportGit = useCallback(
    (path: string, totals: GitTotals) =>
      setGitTotals((prev) => new Map(prev).set(path, totals)),
    []
  )

  const berths: HarborBerth[] = family.map((f) => {
    const head = gitHeads.get(f.id)
    return {
      folderId: f.id,
      path: f.path,
      name: memberLabel(f),
      main: f.id === root,
      branch: head?.branch ?? head?.short_sha ?? f.git_branch,
      current: f.id === activeId,
      git: memberGit.get(f.path),
      agents: panes.flatMap(({ descriptor, state }) =>
        descriptor.agentId &&
        state !== "exited" &&
        paneFolderId(descriptor, family) === f.id
          ? [
              {
                terminalId: descriptor.terminalId,
                agent: descriptor.agentId,
                state,
                title: descriptor.title,
                notification: descriptor.agentSignal?.notification ?? null,
              },
            ]
          : []
      ),
    }
  })
  const working = berths
    .flatMap((berth) => berth.agents)
    .filter((a) => a.state === "working").length
  const asking = panes.filter(
    (row) =>
      row.descriptor.agentId &&
      row.state === "attention" &&
      family.some((f) => f.id === paneFolderId(row.descriptor, family))
  )
  const pending = familyPaths.reduce(
    (sum, path) => {
      const totals = gitTotals.get(path)
      return totals
        ? {
            files: sum.files + totals.files,
            additions: sum.additions + totals.additions,
            deletions: sum.deletions + totals.deletions,
          }
        : sum
    },
    { files: 0, additions: 0, deletions: 0 }
  )
  const openBerth = (folderId: number) =>
    useTabStore.getState().activateFolderWorkspace(folderId)
  return (
    <div className="@container flex h-full flex-col bg-background">
      {/* 首页隐藏时卸载 GitProbe，释放全部 worktree 的 "full" watcher。 */}
      {visible &&
        familyPaths.map((path) => (
          <GitProbe key={path} path={path} onChange={reportGit} />
        ))}
      <div className="min-h-0 flex-1 overflow-auto">
        <div className="mx-auto max-w-[1180px] px-4 pt-4 pb-2 @2xl:px-10">
          <header className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <h1 className="text-sm font-semibold">{projectName(folder)}</h1>
            <Pulse
              items={[
                asking.length > 0 && {
                  key: "attention",
                  hot: true,
                  label: t.rich("pulse.attention", { count: asking.length, b }),
                  target: "home-attention",
                },
                {
                  key: "working",
                  label: t.rich("pulse.working", { count: working, b }),
                  target: "home-harbor",
                },
                {
                  key: "changes",
                  label: (
                    <>
                      {t.rich("pulse.changes", { count: pending.files, b })}
                      {pending.files > 0 && (
                        <>
                          {" "}
                          <LineCounts
                            additions={pending.additions}
                            deletions={pending.deletions}
                          />
                        </>
                      )}
                    </>
                  ),
                  onClick: showGitPanel,
                },
              ]}
            />
          </header>

          <div className="pt-6 pb-4">
            {asking.length > 0 && (
              <Section
                id="home-attention"
                className="mb-7"
                title={t("attention.title")}
                summary={asking.length}
              >
                <AttentionList rows={asking} family={family} berths={berths} />
              </Section>
            )}

            <Section
              id="home-harbor"
              title={t("worktrees.title")}
              summary={t("worktrees.summary", { count: berths.length })}
            >
              <Harbor berths={berths} onOpen={openBerth} />
            </Section>

            <div className="mt-7 grid gap-7 @3xl:grid-cols-2">
              <Section
                title={t("commits.title")}
                action={
                  <button
                    type="button"
                    onClick={showGitPanel}
                    className="hover:text-primary"
                  >
                    Git →
                  </button>
                }
              >
                <div className="rounded-lg border bg-card px-4 py-3.5">
                  <CommitHeatmap paths={familyPaths} />
                </div>
              </Section>
              <Section title={t("tokens.title")} summary={t("tokens.summary")}>
                <div className="rounded-lg border bg-card px-4 py-3.5">
                  <TokenUsage folderId={folder.id} />
                </div>
              </Section>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
