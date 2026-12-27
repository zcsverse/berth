import { useEffect, useState } from "react"
import { toErrorMessage } from "@/lib/app-error"
import { meshStatus, type MeshStatus } from "@/lib/devices"

/** 已入网不等于 Hub 可达。读取失败不能回退到入网表单，避免覆盖已有身份。 */
export function useMeshPanel(open: boolean, busy: boolean) {
  const [info, setInfo] = useState<MeshStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [attempt, setAttempt] = useState(0)
  const [wasReady, setWasReady] = useState(false)
  const ready = open && !busy

  // 关闭后重开、操作结束后均重新核对，避免短暂显示上一次的入网表单。
  if (ready !== wasReady) {
    setWasReady(ready)
    if (ready) {
      setInfo(null)
      setError(null)
    }
  }

  useEffect(() => {
    if (!ready) return
    let cancelled = false
    void meshStatus().then(
      (status) => {
        if (!cancelled) setInfo(status)
      },
      (err) => {
        if (!cancelled) setError(toErrorMessage(err))
      }
    )
    return () => {
      cancelled = true
    }
  }, [ready, attempt])

  function refresh() {
    setInfo(null)
    setError(null)
    setAttempt((n) => n + 1)
  }

  /** 重新核对但不清空当前内容（改完一台设备的角色后用）。 */
  const reload = () => setAttempt((n) => n + 1)

  return { info, error, refresh, reload }
}
