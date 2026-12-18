"use client"

import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import { toRelativeAge } from "@/components/devices/device-health"

interface RelativeAgeProps {
  /** 基准时间戳（毫秒）。 */
  at: number
  /** `lastSeen` 时套用「最后在线于 {age}」文案。 */
  mode?: "age" | "lastSeen"
}

/**
 * 局部维护相对时间刷新的轻量展示组件：
 * 仅驱动自身文本更新，并在页面隐藏（`document.hidden`）时暂停时钟。
 */
export function RelativeAge({ at, mode = "age" }: RelativeAgeProps) {
  const t = useTranslations("Folder.devicesPanel")
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const tick = () => {
      if (!document.hidden) setNow(Date.now())
    }
    const timer = window.setInterval(tick, 1000)
    const onVisibility = () => {
      if (!document.hidden) setNow(Date.now())
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener("visibilitychange", onVisibility)
    }
  }, [])

  const age = toRelativeAge(now - at)
  let formatted: string
  switch (age.unit) {
    case "justNow":
      formatted = t("age.justNow")
      break
    case "seconds":
      formatted = t("age.secondsAgo", { count: age.value })
      break
    case "minutes":
      formatted = t("age.minutesAgo", { count: age.value })
      break
    case "hours":
      formatted = t("age.hoursAgo", { hours: age.value, minutes: age.minutes })
      break
    case "days":
      formatted = t("age.daysAgo", { days: age.value, hours: age.hours })
      break
  }

  return (
    <>
      {mode === "lastSeen" ? t("age.lastSeen", { age: formatted }) : formatted}
    </>
  )
}
