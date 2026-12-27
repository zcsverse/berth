"use client"

import { useEffect, useState, type ReactNode } from "react"
import { useActiveFolder } from "@/contexts/active-folder-context"
import { usePluginErrorText } from "@/hooks/use-plugin-error-text"
import {
  findPluginProblem,
  pluginDevice,
  pluginProblemError,
  usePluginViewsStore,
  type PluginProblem,
} from "@/lib/plugins/plugin-views"
import { watchDeviceLines } from "@/lib/transport/device"

/** 等那台设备装好、同步到同一版本：多久再看一次。 */
const RECHECK_MS = 5000

/**
 * 插件界面外面的一层：插件要在别的设备上跑时，先确认那台在线、装了同一版本；不行就只显示原因，
 * 好了自动出现。已经打开的页面断线时只是藏起来，恢复后还在原处。
 */
export function PluginGate({
  plugin,
  children,
}: {
  plugin: string
  children: ReactNode
}) {
  const { activeFolder } = useActiveFolder()
  // 插件列表变了（装、更新）要重新判断。
  const plugins = usePluginViewsStore((state) => state.plugins)
  const device = pluginDevice(plugin, activeFolder?.path)
  return device ? (
    <RemoteGate
      key={device}
      plugin={plugin}
      device={device}
      version={plugins.find((item) => item.id === plugin)?.version}
    >
      {children}
    </RemoteGate>
  ) : (
    children
  )
}

function RemoteGate({
  plugin,
  device,
  version,
  children,
}: {
  plugin: string
  device: number
  version?: string
  children: ReactNode
}) {
  const errorText = usePluginErrorText()
  const [state, setState] = useState<{
    problem: PluginProblem | null
    opened: boolean
  } | null>(null)

  useEffect(() => {
    let stopped = false
    let latest = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const check = async () => {
      clearTimeout(timer)
      const turn = ++latest
      // 检查本身出错（对方报错而不是不可用）时放行，由插件界面显示那个错误。
      const problem = await findPluginProblem(plugin, device).catch(() => null)
      if (stopped || turn !== latest) return
      setState((previous) => ({
        problem,
        opened: previous?.opened === true || !problem,
      }))
      if (problem) timer = setTimeout(() => void check(), RECHECK_MS)
    }
    void check()
    const unwatch = watchDeviceLines(() => void check())
    return () => {
      stopped = true
      clearTimeout(timer)
      unwatch()
    }
  }, [plugin, device, version])

  return (
    <>
      {state?.problem ? (
        <p className="p-6 text-sm text-muted-foreground">
          {errorText(pluginProblemError(state.problem))}
        </p>
      ) : null}
      {state?.opened ? (
        <div className={state.problem ? "hidden" : "h-full"}>{children}</div>
      ) : null}
    </>
  )
}
