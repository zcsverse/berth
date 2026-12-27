"use client"

import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { useTranslations } from "next-intl"
import { toast } from "@/lib/notify"
import {
  FolderOpenDot,
  Layers,
  MoreHorizontal,
  Plus,
  RefreshCw,
  Search,
  SquareTerminal,
  X,
  FolderPlus,
  MonitorUp,
  Network,
} from "lucide-react"
import { createAndOpenFolderTerminal } from "@/lib/terminal/create-and-open-primary-terminal"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { useTabActions, useTabStore } from "@/contexts/tab-context"
import { useOpenFolderPicker } from "@/hooks/workspace/use-open-folder-picker"
import {
  NEXT_ATTENTION_EVENT,
  OPEN_PROJECT_SWITCHER_EVENT,
  OPEN_SESSION_SWITCHER_EVENT,
} from "@/components/layout/commands/commands"
import { tabFromDescriptor } from "@/lib/terminal/create-and-open-primary-terminal"
import { useTerminalInventorySnapshot } from "@/lib/terminal/terminal-inventory-query"
import { useAgentPaneStore, useAllAgentPanes } from "@/lib/terminal/agent-panes"
import { deviceOf } from "@/lib/transport/device"
import { isDevicePageTerminal } from "@/lib/workspace/tab-scope"
import {
  canOperateDevice,
  reconnectDevice,
  terminalDeviceId,
  useDeviceSnapshotStore,
  useDeviceTransfers,
} from "@/lib/devices"
import {
  computeDeviceProjectItemId,
  filterUnshownHubRemoteProjects,
  useSharedDeviceProjects,
  type SharedDeviceProject,
} from "@/lib/hub-device-projects"
import { updateFolderAlias } from "@/lib/api"
import { revealItemInDir } from "@/lib/platform"
import { toErrorMessage } from "@/lib/app-error"
import { cn } from "@/lib/utils"
import { useAppWorkspaceStore } from "@/stores/app-workspace-store"
import { useAppUiStore } from "@/stores/app-ui-store"
import { agentTypeForTool } from "@/hooks/use-agent-profiles"
import {
  SidebarHeaderActions,
  SidebarHeaderButton,
} from "@/components/layout/sidebar/sidebar-header"
import { useProjectPanelStore } from "@/components/layout/sidebar/views"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  listRowClass,
  listRowIndent,
  MiddleTruncate,
  RowAction,
} from "@/components/ui/list-row"
import { ProjectRow } from "./project-row"
import { useRemoveProject } from "./remove-project-dialog"
import { useRenameWorktree } from "./rename-worktree-dialog"
import { projectMemberOp } from "./untracked-checkouts"
import {
  ProjectMembers,
  SingleMemberProject,
  type MemberFolder,
  type MemberHandlers,
} from "./project-members"
import { DeviceCard } from "./device-card"
import {
  DeviceFeed,
  DeviceTransfers,
  shownDeviceFolders,
  useOsFileDropToDevices,
  type DeviceFeedState,
} from "./device-projects"
import { useDeviceErrorText } from "@/components/devices/devices"
import { AddDeviceDialog } from "@/components/devices/add-device-dialog"
import { MeshDialog } from "@/components/devices/mesh-dialog"
import { useDevicePolling } from "@/components/devices/use-device-polling"
import {
  openDevicePage,
  openDeviceTerminal,
} from "@/components/devices/device-actions"
import { SessionRow, SessionRows, SessionStatus } from "./session-row"
import {
  buildSidebarSessions,
  sessionsDot,
  splitSessions,
  switcherOrder,
  type SidebarSession,
} from "./sidebar-sessions"
import { SessionSwitcher } from "./session-switcher"
import { sidebarRows, type RowFolder } from "./sidebar-rows"
import {
  isMainMember,
  mainFolderId,
  projectName,
} from "@/lib/workspace/projects"

const RECONCILE_AFTER_SLIDE_MS = 300

export interface SidebarProjectListProps {
  /**
   * When false the list stays mounted (preserving local state); the root is
   * hidden + inert and the terminal inventory projection is paused.
   */
  visible?: boolean
  /** 下方面板最大化：列表保持挂载（滚动位置不丢），上面盖一行当前项目摘要，点击还原。 */
  summaryOnly?: boolean
}

/** 列表里一个项目（本机或对方）：显示用的字段与所在设备。 */
interface ListFolder extends RowFolder {
  git_branch: string | null
  device: number
}

/**
 * 侧栏项目视图：项目 → worktree → 会话；本机与设备项目在同一张列表里；
 * 不属于任何项目的会话在「未归属会话」。
 */
const COLLAPSED_DEVICES_KEY = "berth.sidebar.collapsedDevices"
type DeviceKey = number | string

export function SidebarProjectList({
  visible = true,
  summaryOnly = false,
}: SidebarProjectListProps) {
  const t = useTranslations("Folder.sidebar")
  const tDevices = useTranslations("Folder.sidebar.devices")
  const tDevicesPanel = useTranslations("Folder.devicesPanel")
  const tFolderDropdown = useTranslations("Folder.folderNameDropdown")
  const tFileTree = useTranslations("Folder.fileTreeTab")
  const tTerminal = useTranslations("Folder.terminal")
  const tSessions = useTranslations("SidebarSessions")
  const tMembers = useTranslations("ProjectMembers")
  const folders = useAppWorkspaceStore((s) => s.folders)
  const allFolders = useAppWorkspaceStore((s) => s.allFolders)
  const memberFlags = useAppWorkspaceStore((s) => s.memberFlags)
  const staleMembers = useAppWorkspaceStore((s) => s.staleMembers)
  const refreshFolder = useAppWorkspaceStore((s) => s.refreshFolder)
  const { activeFolder } = useActiveFolder()
  const activeTabId = useTabStore((s) => s.activeTabId)
  const allPrimaryTabs = useTabStore((s) => s.tabs)
  // The shared inventory store refreshes at explicit boundaries only (no poll);
  // it is the only source for terminals the GUI did not open itself.
  const terminalInventory = useTerminalInventorySnapshot(visible)
  const panes = useAllAgentPanes(visible)
  const seen = useAgentPaneStore((s) => s.seen)
  const { activateFolderWorkspace, openTerminalTab, switchTab } =
    useTabActions()
  const { openFolderPicker, browserDialog } = useOpenFolderPicker()
  const [dialog, setDialog] = useState<"device" | "mesh" | null>(null)
  const closeDialog = (open: boolean) => {
    if (!open) setDialog(null)
  }
  const addMenu = useMemo(
    () => [
      {
        id: "project",
        icon: FolderPlus,
        label: t("addProject"),
        run: () => void openFolderPicker(),
      },
      {
        id: "device",
        icon: MonitorUp,
        label: tDevicesPanel("addDevice"),
        run: () => setDialog("device"),
      },
      {
        id: "mesh",
        icon: Network,
        label: tDevicesPanel("mesh"),
        run: () => setDialog("mesh"),
      },
    ],
    [openFolderPicker, t, tDevicesPanel]
  )

  const folderById = useMemo(
    () => new Map(allFolders.map((f) => [f.id, f])),
    [allFolders]
  )
  // ── Search box ─────────────────────────────────────────────────────────────
  const [searching, setSearching] = useState(false)
  const [query, setQuery] = useState("")
  const searchInputRef = useRef<HTMLInputElement>(null)
  const closeSearch = useCallback(() => {
    setSearching(false)
    setQuery("")
  }, [])
  const openSearch = useCallback(() => {
    // 面板最大化时上方只有一行，放不下搜索框和结果
    useProjectPanelStore.getState().setMaximized(false)
    setSearching(true)
    requestAnimationFrame(() => searchInputRef.current?.focus())
  }, [])

  useEffect(() => {
    const openProjectList = () => {
      setQuery("")
      openSearch()
    }
    window.addEventListener(OPEN_PROJECT_SWITCHER_EVENT, openProjectList)
    return () =>
      window.removeEventListener(OPEN_PROJECT_SWITCHER_EVENT, openProjectList)
  }, [openSearch])

  // 项目视图每次变为可见，现读全部项目的成员一次：worktree 以 git 为准，
  // 非活动项目没有 HEAD 轮询，靠这里补齐。不依赖列表内容，避免结果回灌再触发。
  const hasProjects = folders.length > 0
  // 每个 root 起一个 git 进程；等侧栏滑入动画（240ms）结束再发，不跟动画抢主线程。
  // 动画期间又关上则取消。
  useEffect(() => {
    if (!visible || !hasProjects) return
    const timer = window.setTimeout(() => {
      const { folders: openFolders, refreshProjectMembers } =
        useAppWorkspaceStore.getState()
      const mainIds = openFolders.filter(isMainMember).map((f) => f.id)
      void refreshProjectMembers(...mainIds)
    }, RECONCILE_AFTER_SLIDE_MS)
    return () => window.clearTimeout(timer)
  }, [hasProjects, visible])

  // ── Devices ────────────────────────────────────────────────────────────────
  // 逐字段订阅：store 里的心跳 RTT 每几秒一变，整体订阅会让整个列表跟着重渲（#19）
  const allDevices = useDeviceSnapshotStore((state) => state.devices)
  const statusOf = useDeviceSnapshotStore((state) => state.statusOf)
  const recheckDevice = useDeviceSnapshotStore((state) => state.recheck)
  const meshController = useDeviceSnapshotStore((state) => state.meshController)
  // 组网里不是管理端时，别的组网设备的项目、终端都打不开（对方入站会拒），侧栏不列它们
  const devices = useMemo(
    () =>
      allDevices.filter((device) => canOperateDevice(device, meshController)),
    [allDevices, meshController]
  )
  const errorText = useDeviceErrorText()
  useOsFileDropToDevices()
  // 拖到设备的文件：进度显示在所在设备的分组下
  const { transfers, dismiss: dismissTransfer } = useDeviceTransfers(
    null,
    (dest) =>
      toast.success(
        tDevices("remote.transferDone", { name: dest.split("/").pop() ?? dest })
      )
  )
  const [feeds, setFeeds] = useState<Record<number, DeviceFeedState>>({})
  const handleFeed = useCallback(
    (deviceId: number, feed: DeviceFeedState) =>
      setFeeds((prev) =>
        prev[deviceId]?.overview === feed.overview &&
        prev[deviceId]?.problem === feed.problem
          ? prev
          : { ...prev, [deviceId]: feed }
      ),
    []
  )
  const rowDevices = useMemo(
    () =>
      new Map(
        devices.map((device) => [
          device.id,
          { id: device.id, name: device.name, state: statusOf(device).state },
        ])
      ),
    [devices, statusOf]
  )
  // 圆盘与网速：只采看得见的卡片；没装 Berth 的设备每次采集都要起一个 ssh，不采
  const metricIds = useMemo(
    () =>
      visible && !summaryOnly
        ? [
            0,
            ...devices
              .filter(
                (device) => device.node && statusOf(device).state === "online"
              )
              .map((device) => device.id),
          ]
        : [],
    [devices, statusOf, summaryOnly, visible]
  )
  useDevicePolling(metricIds)

  // ── Projects of every device, one list ─────────────────────────────────────
  // 对方项目用概览（离线时为缓存）：id 换成本机身份（负数），路径保留对方的原样（工作区归属按它记）。
  const listFolders = useMemo(() => {
    const local: ListFolder[] = folders.map((folder) => ({
      ...folder,
      device: 0,
    }))
    const remote = devices.flatMap((device) =>
      shownDeviceFolders(device.id, feeds[device.id]?.overview).map(
        (project): ListFolder => ({ ...project, device: device.id })
      )
    )
    return [...local, ...remote]
  }, [devices, feeds, folders])
  const listFolderById = useMemo(
    () => new Map(listFolders.map((folder) => [folder.id, folder])),
    [listFolders]
  )

  // ── Sessions ───────────────────────────────────────────────────────────────
  const sessions = useMemo(() => {
    return buildSidebarSessions({
      tabs: allPrimaryTabs,
      panes,
      inventory: terminalInventory,
      folders: listFolders,
      seen,
      // 不属于项目的终端：对方终端没有项目的列在那台设备下，属于没勾选显示的项目的不列出；
      // 从设备开的 SSH 终端按起始目录认
      detachedDevice: (descriptor) => {
        const device = deviceOf(descriptor.terminalId)
        if (device && descriptor.folderId != null) return null
        return terminalDeviceId(descriptor, devices)
      },
    })
  }, [allPrimaryTabs, devices, listFolders, panes, seen, terminalInventory])

  const { rows, unassigned } = useMemo(
    () =>
      sidebarRows(
        [
          { device: 0, folders: listFolders.filter((f) => f.device === 0) },
          ...devices.map((device) => ({
            device: device.id,
            folders: listFolders.filter((f) => f.device === device.id),
          })),
        ],
        sessions
      ),
    [devices, listFolders, sessions]
  )

  // 项目列表按设备分组：本机在前，与其他设备一样可折叠、可打开设备面板
  const local = useDeviceSnapshotStore((state) => state.local)
  const { projects: sharedHubProjects, openProject: openSharedProject } =
    useSharedDeviceProjects()
  const [openingSharedId, setOpeningSharedId] = useState<string | null>(null)
  const pendingRemoteFocusRef = useRef<{
    deviceId: number
    path: string
    expiresAt: number
  } | null>(null)
  const [shownInstanceIds, setShownInstanceIds] = useState<Set<string>>(
    () => new Set()
  )

  // R15：按 `<node_id>:<sha256(path)[..16B]>` 精确计算已在侧栏展示的远端实例 ID，绝不按名称排重。
  useEffect(() => {
    const nodeByDevice = new Map<number, string>()
    for (const dev of devices) {
      const target = dev.target.trim()
      if (target.startsWith("mesh://")) {
        const nodeId = target.slice("mesh://".length).split("/")[0]?.trim()
        if (nodeId) nodeByDevice.set(dev.id, nodeId)
      }
    }
    const remoteFolders = listFolders.filter((f) => f.device !== 0)
    if (remoteFolders.length === 0) return
    let active = true
    void Promise.all(
      remoteFolders.map(async (folder) => {
        const nodeId = nodeByDevice.get(folder.device)
        if (!nodeId || !folder.path) return null
        return computeDeviceProjectItemId(nodeId, folder.path)
      })
    ).then((ids) => {
      if (!active) return
      const next = new Set<string>()
      for (const id of ids) {
        if (id) next.add(id)
      }
      setShownInstanceIds(next)
    })
    return () => {
      active = false
    }
  }, [devices, listFolders])

  const effectiveShownInstanceIds = useMemo(() => {
    const hasRemote = listFolders.some((f) => f.device !== 0)
    return hasRemote ? shownInstanceIds : new Set<string>()
  }, [listFolders, shownInstanceIds])

  // 与上面的设备分组同一条规则：不是管理端就打不开别的组网设备的项目，不列
  const hubRemoteProjects = useMemo(
    () =>
      meshController === true
        ? filterUnshownHubRemoteProjects(
            sharedHubProjects,
            effectiveShownInstanceIds
          )
        : [],
    [effectiveShownInstanceIds, meshController, sharedHubProjects]
  )

  const orphanHubDeviceGroups = useMemo(() => {
    const byNode = new Map<
      string,
      { nodeId: string; deviceName: string; items: SharedDeviceProject[] }
    >()
    // 设备不在侧栏分组里（未同步或无操作权被隐藏）的项目，按节点单独成组
    const visibleDeviceIds = new Set(devices.map((device) => device.id))
    for (const project of hubRemoteProjects) {
      if (project.deviceId !== null && visibleDeviceIds.has(project.deviceId))
        continue
      let group = byNode.get(project.nodeId)
      if (!group) {
        group = {
          nodeId: project.nodeId,
          deviceName: project.deviceName,
          items: [],
        }
        byNode.set(project.nodeId, group)
      }
      group.items.push(project)
    }
    return Array.from(byNode.values())
  }, [devices, hubRemoteProjects])

  const handleOpenSharedProject = useCallback(
    (project: SharedDeviceProject) => {
      if (!project.canOpen || openingSharedId !== null) return
      setOpeningSharedId(project.id)
      void openSharedProject(project, {
        onActivate: ({ deviceId, path }) => {
          if (deviceId === null) return
          const matched = listFolders.find(
            (f) => f.device === deviceId && f.path === path
          )
          if (matched) {
            pendingRemoteFocusRef.current = null
            activateFolderWorkspace(matched.id)
          } else {
            // 首次加入 shown：等待 DeviceFeed 返回目标设备精确目录后立刻切换焦点（15s 超时自动放弃）。
            pendingRemoteFocusRef.current = {
              deviceId,
              path,
              expiresAt: Date.now() + 15_000,
            }
          }
        },
      })
        .catch((error) => {
          toast.error(toErrorMessage(error))
        })
        .finally(() => {
          setOpeningSharedId(null)
        })
    },
    [activateFolderWorkspace, listFolders, openSharedProject, openingSharedId]
  )

  useEffect(() => {
    const pending = pendingRemoteFocusRef.current
    if (!pending) return
    if (Date.now() > pending.expiresAt) {
      pendingRemoteFocusRef.current = null
      return
    }
    const snap = useDeviceSnapshotStore.getState()
    const targetDev = snap.devices.find((d) => d.id === pending.deviceId)
    const devState = targetDev ? snap.statusOf(targetDev).state : null
    if (devState === "offline") {
      pendingRemoteFocusRef.current = null
      return
    }
    const matched = listFolders.find(
      (f) => f.device === pending.deviceId && f.path === pending.path
    )
    if (!matched) return
    pendingRemoteFocusRef.current = null
    activateFolderWorkspace(matched.id)
  }, [activateFolderWorkspace, listFolders])

  // 用户主动切到其他项目时取消尚未落地的远端焦点定位，防止迟到数据抢走焦点（O02）。
  useEffect(() => {
    const pending = pendingRemoteFocusRef.current
    if (!pending || !activeFolder) return
    const current = listFolders.find((f) => f.id === activeFolder.id)
    if (
      current?.device !== pending.deviceId ||
      current?.path !== pending.path
    ) {
      pendingRemoteFocusRef.current = null
    }
  }, [activeFolder, listFolders])

  const renderSharedRemoteRow = (project: SharedDeviceProject) => (
    <button
      key={project.id}
      type="button"
      disabled={!project.canOpen || openingSharedId === project.id}
      onClick={() => handleOpenSharedProject(project)}
      title={
        project.gitRemote
          ? `${project.name} · ${project.deviceName} (${project.gitRemote})`
          : `${project.name} · ${project.deviceName}`
      }
      className={listRowClass(
        false,
        "gap-2 pr-2 disabled:cursor-not-allowed disabled:opacity-45"
      )}
      style={{ paddingLeft: listRowIndent(0) }}
    >
      <Layers aria-hidden className="size-[1rem] shrink-0 text-primary" />
      <MiddleTruncate text={project.name} className="flex-1" />
      {project.hasDuplicateName && project.gitRemote ? (
        <span className="max-w-[96px] shrink-0 truncate text-[0.6875rem] text-muted-foreground">
          {project.gitRemote}
        </span>
      ) : null}
    </button>
  )
  const deviceGroups = useMemo(() => {
    const projectCount = (id: number) =>
      tDevices("projectCount", {
        count: rows.filter((row) => row.device === id).length,
      })
    const localName = local?.host || tDevices("local")
    return [
      {
        id: 0,
        name: localName,
        os: local?.os,
        offline: false,
        // 读不到主机名时名称本身就是「本机」，不重复写
        title: `${localName}${local?.host ? ` · ${tDevices("local")}` : ""}\n${projectCount(0)}`,
      },
      ...devices.map((device) => {
        const { state, message, keyMissing } = statusOf(device)
        const feed = feeds[device.id]
        const offline = state === "offline"
        return {
          id: device.id,
          name: device.name,
          os: feed?.overview?.os,
          offline,
          title: [
            `${device.name} · ${tDevices(keyMissing ? "status.needsKey" : `status.${state}`)}`,
            offline ? errorText(message) : null,
            feed?.problem ? tDevices(feed.problem) : null,
            projectCount(device.id),
          ]
            .filter(Boolean)
            .join("\n"),
        }
      }),
    ]
  }, [devices, errorText, feeds, local, rows, statusOf, tDevices])

  // ── Row actions ────────────────────────────────────────────────────────────
  const handleSelectFolder = useCallback(
    (folderId: number) => {
      const folder = folderById.get(folderId)
      if (!folder) return
      activateFolderWorkspace(folderId)
    },
    [activateFolderWorkspace, folderById]
  )
  // 点项目行：回到这个项目上次停留的成员，没有就是主成员。
  const handleSelectProject = useCallback(
    (folderId: number) => {
      const folder = folderById.get(folderId)
      if (!folder) return
      const main = mainFolderId(folder)
      const { recentFolderIds } = useAppWorkspaceStore.getState()
      const last = recentFolderIds.find((id) => {
        const recent = folderById.get(id)
        return recent != null && mainFolderId(recent) === main
      })
      handleSelectFolder(last ?? folderId)
    },
    [folderById, handleSelectFolder]
  )

  const selectSession = useCallback(
    (session: SidebarSession) => {
      if (session.tabId) switchTab(session.tabId)
      else if (session.descriptor) {
        const descriptor = session.descriptor
        // 未归属的终端不按 cwd 补项目，留下显示路径
        openTerminalTab(
          session.folderId == null
            ? tabFromDescriptor(descriptor, {
                agentType:
                  agentTypeForTool(descriptor.agentId, session.device) ??
                  undefined,
                title: session.title,
                folderId: null,
                detachedFolderPath: descriptor.initialCwd,
              })
            : tabFromDescriptor(descriptor),
          true
        )
      }
      // 点的是 Agent / 终端：展开辅助面板显示终端；没有项目的显示在设备页面，不用展开
      const tab = allPrimaryTabs.find((item) => item.id === session.tabId)
      if (
        !isDevicePageTerminal(
          tab ?? { kind: "terminal", folderId: session.folderId }
        )
      )
        useAppUiStore.getState().setAuxPanelOpen(true)
    },
    [allPrimaryTabs, openTerminalTab, switchTab]
  )

  // 各项目与未归属的会话，按列表顺序
  const listedSessions = useMemo(
    () => [...rows.flatMap((row) => row.sessions), ...unassigned],
    [rows, unassigned]
  )
  // 停下后还没看的：命令每执行一次跳到当前之后的下一个
  const attention = useMemo(
    () => listedSessions.filter((session) => session.dot === "attention"),
    [listedSessions]
  )
  const jumpToAttention = useCallback(() => {
    const at = attention.findIndex((session) => session.tabId === activeTabId)
    const next = attention[(at + 1) % attention.length]
    if (next) selectSession(next)
  }, [activeTabId, attention, selectSession])

  // 会话切换器：最近用过的顺序随打开事件带来，开着时不跳动；null 为关闭
  const [switcherRecent, setSwitcherRecent] = useState<
    readonly string[] | null
  >(null)
  useEffect(() => {
    const openSwitcher = (event: Event) =>
      setSwitcherRecent((event as CustomEvent<readonly string[]>).detail)
    const nextAttention = () => {
      if (attention.length === 0) toast.info(tSessions("noAttention"))
      else jumpToAttention()
    }
    window.addEventListener(OPEN_SESSION_SWITCHER_EVENT, openSwitcher)
    window.addEventListener(NEXT_ATTENTION_EVENT, nextAttention)
    return () => {
      window.removeEventListener(OPEN_SESSION_SWITCHER_EVENT, openSwitcher)
      window.removeEventListener(NEXT_ATTENTION_EVENT, nextAttention)
    }
  }, [attention.length, jumpToAttention, tSessions])

  // 项目名记在项目记录上（接口沿用旧名 alias），与目录名无关。
  const handleRenameProject = useCallback(
    async (folderId: number, name: string) => {
      try {
        await updateFolderAlias(folderId, name)
        await refreshFolder(folderId)
      } catch (err) {
        toast.error(
          t("toasts.renameProjectFailed", { message: toErrorMessage(err) })
        )
      }
    },
    [refreshFolder, t]
  )

  const handleSetFolderPinned = useCallback(
    async (folderId: number, pinned: boolean) => {
      if (!folderById.has(folderId)) return
      try {
        await updateFolderAlias(folderId, null, pinned, false)
        await refreshFolder(folderId)
      } catch (err) {
        toast.error(
          t("toasts.pinFolderFailed", { message: toErrorMessage(err) })
        )
      }
    },
    [folderById, refreshFolder, t]
  )

  const handleOpenInSystemExplorer = useCallback(
    (folderId: number) => {
      const folder = folderById.get(folderId)
      if (!folder) return
      void revealItemInDir(folder.path).catch(() => {
        toast.error(tFileTree("toasts.openDirectoryFailed"))
      })
    },
    [folderById, tFileTree]
  )

  // 手动展开 / 收起过的项目（键 `设备:主成员`）；没动过的按「当前成员在不在里面」。
  const [openOverride, setOpenOverride] = useState<
    ReadonlyMap<string, boolean>
  >(() => new Map())

  // 折叠的设备分组，跨重启记住（组网里没同步到本机的设备用 `hub:<节点>`）。
  const [collapsedDevices, setCollapsedDevices] = useState<
    ReadonlySet<DeviceKey>
  >(() => {
    try {
      return new Set(
        JSON.parse(localStorage.getItem(COLLAPSED_DEVICES_KEY) ?? "[]")
      )
    } catch {
      return new Set()
    }
  })
  // 离线设备默认折叠；手动展开只在本次有效，不影响记住的折叠。
  const [openedOffline, setOpenedOffline] = useState<ReadonlySet<DeviceKey>>(
    () => new Set()
  )
  const isCollapsed = (key: DeviceKey, offline: boolean) =>
    offline ? !openedOffline.has(key) : collapsedDevices.has(key)
  const toggleDevice = (key: DeviceKey, offline: boolean) => {
    const next = new Set(offline ? openedOffline : collapsedDevices)
    if (!next.delete(key)) next.add(key)
    if (offline) {
      setOpenedOffline(next)
      return
    }
    setCollapsedDevices(next)
    localStorage.setItem(COLLAPSED_DEVICES_KEY, JSON.stringify([...next]))
  }

  const { requestRemove, removeDialog } = useRemoveProject()
  const handleRemoveFromWorkspace = useCallback(
    (folderId: number) => requestRemove(folderId, "remove"),
    [requestRemove]
  )
  const { requestRename, renameDialog } = useRenameWorktree()

  // 成员归属的改动（设主成员、改挂）：完成后重读涉及的项目（`also` 是目标项目里的成员）。
  const memberOp = useCallback(
    async (
      folderId: number,
      action: "main" | "move",
      params?: Record<string, unknown>,
      also?: number
    ) => {
      try {
        await projectMemberOp(folderId, action, params)
      } catch (err) {
        toast.error(
          tMembers("memberOpFailed", { message: toErrorMessage(err) })
        )
      }
      await useAppWorkspaceStore
        .getState()
        .refreshProjectMembers(folderId, ...(also == null ? [] : [also]))
    },
    [tMembers]
  )

  // 成员行的操作：开终端，看改动，设主成员 / 改挂 / 移出，改名 / 删除 / 清理。
  const memberHandlers = useMemo<MemberHandlers>(
    () => ({
      onSelect: handleSelectFolder,
      onReveal: handleOpenInSystemExplorer,
      onOpenSession: selectSession,
      onOpenTerminal: (folder: MemberFolder) =>
        void createAndOpenFolderTerminal(
          { cwd: folder.path, folderId: folder.id },
          tTerminal
        ),
      onViewChanges: (folderId: number) => {
        handleSelectFolder(folderId)
        useProjectPanelStore.getState().showPanel("changes")
      },
      onRename: requestRename,
      onDelete: (folderId: number) => requestRemove(folderId, "delete"),
      onPrune: (folderId: number) => requestRemove(folderId, "prune"),
      onDetach: (folderId: number) => requestRemove(folderId, "detach"),
      onSetMain: (folderId: number) => void memberOp(folderId, "main"),
      onMove: (folderId: number, projectId: number) => {
        const target = useAppWorkspaceStore
          .getState()
          .allFolders.find((f) => f.project_id === projectId)
        void memberOp(folderId, "move", { project: projectId }, target?.id)
      },
      onJoined: (mainId: number) =>
        void useAppWorkspaceStore.getState().refreshProjectMembers(mainId),
    }),
    [
      handleOpenInSystemExplorer,
      handleSelectFolder,
      memberOp,
      requestRemove,
      requestRename,
      selectSession,
      tTerminal,
    ]
  )

  // ── Search ─────────────────────────────────────────────────────────────────
  const q = query.trim().toLocaleLowerCase()
  const matches = useCallback(
    (folder: ListFolder) =>
      [projectName(folder), folder.name, folder.path, folder.git_branch]
        .filter(Boolean)
        .some((value) => value?.toLocaleLowerCase().includes(q)),
    [q]
  )
  const searchHits = useMemo(
    () =>
      q
        ? rows.filter((row) =>
            row.members.some((member) =>
              matches(listFolderById.get(member.folderId)!)
            )
          )
        : [],
    [listFolderById, matches, q, rows]
  )
  const sessionHits = useMemo(
    () =>
      q
        ? listedSessions.filter((session) =>
            session.title.toLocaleLowerCase().includes(q)
          )
        : [],
    [listedSessions, q]
  )
  const pickSearchedFolder = useCallback(
    (folderId: number) => {
      handleSelectProject(folderId)
      closeSearch()
    },
    [closeSearch, handleSelectProject]
  )

  // ── Render ─────────────────────────────────────────────────────────────────
  const openFolderButton = (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => void openFolderPicker()}
    >
      <FolderOpenDot className="mr-1.5 h-3.5 w-3.5" aria-hidden />
      {tFolderDropdown("openFolder")}
    </Button>
  )

  /** 会话所在「项目 ⎇ 成员」（主成员只写项目名）：搜索结果、折叠项目的会话行与会话切换器用。 */
  const projectLabel = (folderId: number | null) => {
    const folder = folderId == null ? null : listFolderById.get(folderId)
    if (!folder) return null
    const name = projectName(folder)
    return isMainMember(folder) ? name : `${name} ⎇ ${folder.name}`
  }
  const switcherEntries = switcherRecent
    ? switcherOrder(listedSessions, switcherRecent, activeTabId).map(
        (session) => ({
          session,
          // 没有项目的会话归在所在设备下：显示设备名
          project:
            projectLabel(session.folderId) ??
            deviceGroups.find((group) => group.id === session.device)?.name ??
            "",
        })
      )
    : []

  const renderSession = (
    session: SidebarSession,
    trailing?: string | null,
    afterSelect?: () => void
  ) => (
    <SessionRow
      key={session.id}
      title={session.title}
      notification={session.notification}
      agentType={session.agentType}
      device={session.device}
      dot={session.dot}
      active={session.tabId != null && session.tabId === activeTabId}
      trailing={trailing}
      onSelect={() => {
        selectSession(session)
        afterSelect?.()
      }}
    />
  )

  /** 添加项目弹窗的标题：`添加项目 · 设备 / 空间`。 */
  const addTitle = (device: number, space?: string) => {
    const name = deviceGroups.find((group) => group.id === device)?.name
    return `${t("addProject")} · ${[name, space].filter(Boolean).join(" / ")}`
  }

  // 「移到项目」的候选：本机的项目（设备项目的成员不能改挂到本机）。
  const moveTargets = rows.flatMap((row) => {
    const head = row.device === 0 ? folderById.get(row.mainId) : undefined
    return head?.project_id != null
      ? [{ projectId: head.project_id, name: projectName(head) }]
      : []
  })

  /**
   * 一个项目：项目行 + 展开的成员行；收起时项目行汇总各成员的状态。
   * 多个成员时点项目行只展开 / 收起（默认展开当前成员所在的项目）；只有一个成员时并成一行，点击即选中。
   * 搜索结果里点它则跳到它上次停留的成员。
   */
  const renderRow = (
    row: (typeof rows)[number],
    onPick?: (folderId: number) => void
  ) => {
    const head =
      listFolderById.get(row.mainId) ??
      listFolderById.get(row.members[0].folderId)!
    const key = `${row.device}:${row.mainId}`
    const project = {
      onAddProject: (spaceFolderId: number) =>
        void openFolderPicker({
          device: row.device,
          spaceFolderId,
          title: addTitle(row.device, projectName(head)),
        }),
      folderId: head.id,
      folderName: projectName(head),
      pinned: head.project?.pinned_at != null,
      onRemoveFromWorkspace: handleRemoveFromWorkspace,
      onRename: handleRenameProject,
      onSetPinned: handleSetFolderPinned,
    }
    const members = {
      row,
      device: rowDevices.get(row.device) ?? null,
      moveTargets: moveTargets.filter(
        (target) => target.projectId !== folderById.get(head.id)?.project_id
      ),
      folderOf: (id: number) => listFolderById.get(id),
      activeFolderId: activeFolder?.id ?? null,
      visible,
      handlers: memberHandlers,
    }
    // 有失效成员时仍按多成员展开，才点得到「清理」
    const only =
      row.members.length === 1 &&
      !memberFlags.get(row.members[0].folderId)?.stale &&
      !staleMembers.some((folder) => mainFolderId(folder) === row.mainId)
        ? listFolderById.get(row.members[0].folderId)
        : undefined
    if (only)
      return (
        <SingleMemberProject
          key={key}
          {...members}
          project={project}
          folder={only}
          onPick={onPick && (() => onPick(head.id))}
        />
      )
    const current = row.members.some(
      (member) => member.folderId === activeFolder?.id
    )
    const expanded = openOverride.get(key) ?? current
    // 收起时只列有动静的会话；展开后会话在各成员行下
    const { listed, rest } =
      expanded || onPick
        ? { listed: [], rest: row.sessions }
        : splitSessions(row.sessions, false)
    return (
      <Fragment key={key}>
        <ProjectRow
          {...project}
          device={members.device}
          selected={current && !expanded}
          current={current}
          expanded={expanded}
          note={t("memberCount", { count: row.members.length })}
          sessions={rest}
          onOpenSession={selectSession}
          onClick={
            onPick
              ? () => onPick(head.id)
              : () =>
                  setOpenOverride((prev) => new Map(prev).set(key, !expanded))
          }
        />
        {expanded ? <ProjectMembers {...members} flags={memberFlags} /> : null}
        <SessionRows sessions={listed} level={1} onOpen={selectSession} />
      </Fragment>
    )
  }

  /** 设备标题上的操作：离线时只能重连；添加项目要对方装了 Berth。 */
  const deviceActions = (group: (typeof deviceGroups)[number]) => {
    const device = devices.find((item) => item.id === group.id)
    return (
      <>
        {group.offline ? (
          device ? (
            <RowAction
              icon={RefreshCw}
              label={tDevicesPanel("reconnect")}
              onClick={() => {
                if (device.node)
                  void reconnectDevice(device.id).catch((error) =>
                    toast.error(toErrorMessage(error))
                  )
                void recheckDevice(device)
              }}
            />
          ) : null
        ) : (
          <RowAction
            icon={SquareTerminal}
            label={tDevices("newTerminal")}
            onClick={() =>
              void openDeviceTerminal(group.id).catch((error) =>
                toast.error(toErrorMessage(error))
              )
            }
          />
        )}
        {group.id === 0 || (device?.node && !group.offline) ? (
          <RowAction
            icon={Plus}
            label={t("addProject")}
            onClick={() =>
              void openFolderPicker({
                device: group.id,
                title: addTitle(group.id),
              })
            }
          />
        ) : null}
        <RowAction
          icon={MoreHorizontal}
          label={tDevices("openPage")}
          onClick={() => openDevicePage(group.id)}
        />
      </>
    )
  }

  let body: React.ReactNode
  if (
    listFolders.length === 0 &&
    sessions.length === 0 &&
    devices.length === 0 &&
    hubRemoteProjects.length === 0
  ) {
    body = (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 px-3 text-xs text-muted-foreground">
        <span>{t("noProjects")}</span>
        {openFolderButton}
      </div>
    )
  } else if (q) {
    const sharedHits = hubRemoteProjects.filter(
      (project) =>
        (project.name ?? "").toLowerCase().includes(q) ||
        (project.spaceName ?? "").toLowerCase().includes(q) ||
        (project.deviceName ?? "").toLowerCase().includes(q) ||
        (project.gitRemote ?? "").toLowerCase().includes(q)
    )
    // 搜索：跨工作区平铺匹配的项目与会话，点结果后收起
    body = (
      <ScrollArea className="min-h-0 flex-1 px-1.5 pb-1.5">
        <div className="flex flex-col pt-1">
          {searchHits.map((row) => renderRow(row, pickSearchedFolder))}
          {sharedHits.map((project) => renderSharedRemoteRow(project))}
          {sessionHits.map((session) =>
            renderSession(session, projectLabel(session.folderId), closeSearch)
          )}
          {searchHits.length + sharedHits.length + sessionHits.length === 0 ? (
            <div className="px-3 py-3 text-center text-xs text-muted-foreground">
              {t("noProjectsFound")}
            </div>
          ) : null}
        </div>
      </ScrollArea>
    )
  } else {
    body = (
      <ScrollArea className="min-h-0 flex-1 px-1.5 pb-1.5">
        <div className="flex flex-col">
          {deviceGroups.map((group) => {
            const collapsed = isCollapsed(group.id, group.offline)
            const sessionsHere = unassigned.filter(
              (session) => session.device === group.id
            )
            const sharedHere =
              group.id === 0
                ? []
                : hubRemoteProjects.filter(
                    (project) => project.deviceId === group.id
                  )
            const rowsHere = rows.filter((row) => row.device === group.id)
            return (
              <DeviceCard
                key={group.id}
                deviceId={group.id}
                os={group.os}
                name={group.name}
                title={group.title}
                offline={group.offline}
                collapsed={collapsed}
                onToggle={() => toggleDevice(group.id, group.offline)}
                actions={deviceActions(group)}
                transfers={
                  <DeviceTransfers
                    transfers={transfers.filter(
                      (item) => item.deviceId === group.id
                    )}
                    dismiss={dismissTransfer}
                  />
                }
              >
                {rowsHere.length + sharedHere.length + sessionsHere.length >
                0 ? (
                  <>
                    {rowsHere.map((row) => renderRow(row))}
                    {sharedHere.map((project) =>
                      renderSharedRemoteRow(project)
                    )}
                    {/* 没有项目的会话直接列在所在设备下 */}
                    {sessionsHere.map((session) => renderSession(session))}
                  </>
                ) : null}
              </DeviceCard>
            )
          })}
          {orphanHubDeviceGroups.map((group) => {
            const key = `hub:${group.nodeId}`
            const offline = !group.items.some((project) => project.online)
            const collapsed = isCollapsed(key, offline)
            return (
              <DeviceCard
                key={key}
                name={group.deviceName}
                title={`${group.deviceName} · ${tDevices(offline ? "offline" : "status.online")}\n${tDevices("projectCount", { count: group.items.length })}`}
                offline={offline}
                collapsed={collapsed}
                onToggle={() => toggleDevice(key, offline)}
              >
                {group.items.map((project) => renderSharedRemoteRow(project))}
              </DeviceCard>
            )
          })}
        </div>
      </ScrollArea>
    )
  }

  return (
    <div
      data-testid="sidebar-project-list-root"
      className={cn(
        "relative flex min-h-0 flex-1 flex-col",
        !visible && "hidden"
      )}
      aria-hidden={visible ? undefined : true}
      inert={visible ? undefined : true}
    >
      {devices.map((device) =>
        device.node ? (
          <DeviceFeed
            key={device.id}
            deviceId={device.id}
            live={statusOf(device).state === "online"}
            onUpdate={handleFeed}
          />
        ) : null
      )}
      {summaryOnly ? (
        <button
          type="button"
          onClick={() => useProjectPanelStore.getState().setMaximized(false)}
          title={tSessions("restoreList")}
          className="absolute inset-0 z-10 flex items-start gap-1.5 bg-sidebar px-3 pt-1.5 text-left text-xs text-muted-foreground hover:text-foreground"
        >
          <span className="min-w-0 truncate">
            {(activeFolder && projectLabel(activeFolder.id)) || t("title")}
          </span>
          <SessionStatus dot={sessionsDot(listedSessions)} className="h-4" />
        </button>
      ) : null}
      <SidebarHeaderActions>
        <SidebarHeaderButton
          icon={Search}
          label={t("searchProjectsPlaceholder")}
          onClick={searching ? closeSearch : openSearch}
        />
        <SidebarHeaderButton icon={Plus} label={t("add")} menu={addMenu} />
      </SidebarHeaderActions>

      {searching && !summaryOnly ? (
        <div className="shrink-0 border-b border-border/50 px-1.5 py-1.5">
          <div className="relative">
            <Search
              aria-hidden
              className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              ref={searchInputRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.stopPropagation()
                  closeSearch()
                  return
                }
                if (event.key !== "Enter" || event.nativeEvent.isComposing)
                  return
                // 回车切项目：有搜索词取第一条匹配，空搜索回到上一个项目
                const { recentFolderIds } = useAppWorkspaceStore.getState()
                const here = activeFolder ? mainFolderId(activeFolder) : null
                const target = q
                  ? searchHits[0]?.members[0].folderId
                  : recentFolderIds.find((id) => {
                      const recent = folderById.get(id)
                      return recent != null && mainFolderId(recent) !== here
                    })
                if (target == null) {
                  if (!sessionHits[0]) return
                  selectSession(sessionHits[0])
                } else handleSelectProject(target)
                event.preventDefault()
                closeSearch()
              }}
              placeholder={t("searchProjectsPlaceholder")}
              className="h-8 rounded-full bg-muted/30 pl-8 pr-8 text-sm"
            />
            {query ? (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="absolute right-1.5 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground hover:bg-muted hover:text-foreground"
                aria-label={t("clearSearch")}
              >
                <X className="h-3.5 w-3.5" />
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {body}

      <SessionSwitcher
        open={switcherRecent != null}
        onOpenChange={(open) => {
          if (!open) setSwitcherRecent(null)
        }}
        entries={switcherEntries}
        onSelect={selectSession}
      />

      {removeDialog}
      {renameDialog}
      {browserDialog}
      <AddDeviceDialog open={dialog === "device"} onOpenChange={closeDialog} />
      <MeshDialog open={dialog === "mesh"} onOpenChange={closeDialog} />
    </div>
  )
}
