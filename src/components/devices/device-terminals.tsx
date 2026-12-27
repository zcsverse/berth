"use client"

import { useMemo, useState } from "react"
import { Maximize2, Minimize2, Plus, SquareTerminal, X } from "lucide-react"
import { useTranslations } from "next-intl"
import { openDeviceTerminal } from "@/components/devices/device-actions"
import { useDeviceErrorText } from "@/components/devices/devices"
import { SessionStatus } from "@/components/sidebar/session-row"
import { usePrimaryTabFace } from "@/components/tabs/tab-item"
import { TerminalView } from "@/components/terminal/terminal-view"
import { Button } from "@/components/ui/button"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import { toErrorMessage } from "@/lib/app-error"
import {
  terminalDeviceId,
  useDevicesPanelStore,
  useDeviceSnapshotStore,
} from "@/lib/devices"
import { toast } from "@/lib/notify"
import { handleTerminalExit } from "@/lib/terminal/terminal-exit-cleanup"
import {
  removeTerminalRecordIdempotent,
  terminateTerminalProcess,
} from "@/lib/terminal/terminal-record-cleanup"
import { cn } from "@/lib/utils"
import { isTerminalTab, type TerminalTab } from "@/lib/workspace/primary-tabs"
import { isDevicePageTerminal } from "@/lib/workspace/tab-scope"
import { useTabStore } from "@/stores/tab-store"

/** 这台设备上不属于项目的终端，按打开顺序。 */
export function useDeviceTerminals(deviceId: number): TerminalTab[] {
  const tabs = useTabStore((s) => s.tabs)
  const devices = useDeviceSnapshotStore((s) => s.devices)
  return useMemo(
    () =>
      tabs
        .filter(isTerminalTab)
        .filter(
          (tab) =>
            isDevicePageTerminal(tab) &&
            terminalDeviceId(tab, devices) === deviceId
        ),
    [tabs, devices, deviceId]
  )
}

/** 设备的终端：一行标签，下面是当前终端；一个都没有时只有打开按钮，不替用户开。 */
export function DeviceTerminals({
  deviceId,
  tabs,
  canOpen,
  active,
}: {
  deviceId: number
  tabs: readonly TerminalTab[]
  canOpen: boolean
  active: boolean
}) {
  const t = useTranslations("Folder.devicesPanel")
  const tTerminal = useTranslations("Folder.terminal")
  const errorText = useDeviceErrorText()
  const selected = useDevicesPanelStore((s) => s.terminals[deviceId])
  const maximized = useDevicesPanelStore((s) => s.maximized)
  const [opening, setOpening] = useState(false)
  const current =
    tabs.find((tab) => tab.id === selected) ?? tabs[tabs.length - 1]

  const open = async () => {
    if (opening) return false
    setOpening(true)
    try {
      await openDeviceTerminal(deviceId)
      return true
    } catch (error) {
      toast.error(errorText(toErrorMessage(error)))
      return false
    } finally {
      setOpening(false)
    }
  }

  if (!current)
    return (
      <div className="grid min-h-28 flex-1 place-items-center">
        <Button
          size="sm"
          variant="outline"
          disabled={opening}
          onClick={() => void open()}
        >
          <SquareTerminal aria-hidden />
          {t("terminal")}
        </Button>
      </div>
    )

  const sizeLabel = t(maximized ? "restoreTerminal" : "maximizeTerminal")
  return (
    <section className="flex min-h-28 flex-1 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-0.5 border-b border-border px-2">
        <div className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]">
          {tabs.map((tab) => (
            <DeviceTerminalTab
              key={tab.id}
              tab={tab}
              active={tab === current}
              onSelect={() =>
                useDevicesPanelStore.setState((state) => ({
                  terminals: { ...state.terminals, [deviceId]: tab.id },
                }))
              }
            />
          ))}
        </div>
        {canOpen ? (
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={opening}
            title={t("terminal")}
            aria-label={t("terminal")}
            onClick={() => void open()}
          >
            <Plus aria-hidden />
          </Button>
        ) : null}
        <Button
          size="icon-xs"
          variant="ghost"
          className="ml-auto"
          title={sizeLabel}
          aria-label={sizeLabel}
          aria-pressed={maximized}
          onClick={() =>
            useDevicesPanelStore.setState({ maximized: !maximized })
          }
        >
          {maximized ? <Minimize2 aria-hidden /> : <Maximize2 aria-hidden />}
        </Button>
      </div>
      <div className="relative min-h-0 flex-1 overflow-hidden">
        <TerminalView
          key={current.terminalId}
          terminalId={current.terminalId}
          isActive={active}
          isVisible
          onProcessExited={(terminalId, exitCode) =>
            handleTerminalExit(
              terminalId,
              exitCode,
              (code) =>
                tTerminal("exitedWithCode", { name: current.title, code }),
              removeTerminalRecordIdempotent
            )
          }
          onReopen={
            canOpen
              ? async () => {
                  if (await open()) useTabStore.getState().closeTab(current.id)
                }
              : undefined
          }
        />
      </div>
    </section>
  )
}

function DeviceTerminalTab({
  tab,
  active,
  onSelect,
}: {
  tab: TerminalTab
  active: boolean
  onSelect: () => void
}) {
  const t = useTranslations("Folder.tabs")
  const tTerminal = useTranslations("Folder.terminal")
  const { label, icon, paneStatus } = usePrimaryTabFace(tab)
  const close = () => {
    void terminateTerminalProcess(tab.terminalId).catch((error) =>
      toast.error(toErrorMessage(error) || tTerminal("actionFailed"))
    )
    useTabStore.getState().closeTab(tab.id)
  }
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          className={cn(
            "flex h-7 shrink-0 items-center rounded-md",
            active ? "bg-accent" : "text-muted-foreground hover:bg-muted"
          )}
        >
          <button
            type="button"
            aria-current={active || undefined}
            title={label}
            onClick={onSelect}
            className="flex h-full items-center gap-1.5 rounded-md pl-2 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
          >
            {icon}
            <span className="max-w-40 truncate">{label}</span>
            <SessionStatus dot={paneStatus} />
          </button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={`${t("closeTerminalTab")} · ${label}`}
            onClick={close}
          >
            <X aria-hidden />
          </Button>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={close}>
          {tTerminal("closeTabDetach")}
        </ContextMenuItem>
        {/* 钉住后移到标签组，在所有项目里都看得到 */}
        <ContextMenuItem
          onSelect={() => {
            const store = useTabStore.getState()
            store.pinTab(tab.id)
            store.switchTab(tab.id)
          }}
        >
          {t("pinGlobal")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  )
}
