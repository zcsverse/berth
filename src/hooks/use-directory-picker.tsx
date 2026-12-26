"use client"

import { useCallback, useRef, useState } from "react"
import { DirectoryBrowserDialog } from "@/components/shared/directory-browser-dialog"
import { isLocalDesktop, openFileDialog } from "@/lib/platform"

interface PickOptions {
  title?: string
  /** 从这个目录开始选。 */
  from?: string
}

/**
 * 选本机（宿主）上的一个目录，取消为 `null`：桌面弹系统目录框，远程浏览器用应用内的目录浏览器。
 * `dialog` 必须渲染出来，否则远程浏览器里点了没反应。
 */
export function useDirectoryPicker() {
  const [open, setOpen] = useState(false)
  const [options, setOptions] = useState<PickOptions>({})
  const resolver = useRef<((dir: string | null) => void) | null>(null)

  const settle = useCallback((dir: string | null) => {
    resolver.current?.(dir)
    resolver.current = null
  }, [])

  const pick = useCallback(
    async (next: PickOptions = {}): Promise<string | null> => {
      if (isLocalDesktop()) {
        const selected = await openFileDialog({
          directory: true,
          multiple: false,
          title: next.title,
          defaultPath: next.from,
        })
        return (Array.isArray(selected) ? selected[0] : selected) ?? null
      }
      settle(null)
      return new Promise((resolve) => {
        resolver.current = resolve
        setOptions(next)
        setOpen(true)
      })
    },
    [settle]
  )

  const dialog = (
    <DirectoryBrowserDialog
      open={open}
      onOpenChange={(value) => {
        setOpen(value)
        if (!value) settle(null)
      }}
      title={options.title}
      initialPath={options.from}
      onSelect={settle}
    />
  )

  return { pick, dialog }
}
