"use client"

import { cn } from "@/lib/utils"
import { detectOsKind, type OsKind } from "./probe-format"

interface DeviceOsIconProps {
  os?: string | null
  className?: string
}

const OS_TITLES: Record<OsKind, string> = {
  ubuntu: "Ubuntu",
  debian: "Debian",
  centos: "CentOS / RHEL",
  alpine: "Alpine Linux",
  arch: "Arch Linux",
  macos: "macOS",
  windows: "Windows",
  linux: "Linux",
}

/** 根据 `stats.os` 自动渲染操作系统图标。 */
export function DeviceOsIcon({ os, className }: DeviceOsIconProps) {
  const kind = detectOsKind(os)
  const title = os?.trim() || OS_TITLES[kind]
  const cls = cn("h-3.5 w-3.5 shrink-0", className)

  switch (kind) {
    case "ubuntu":
      return (
        <svg
          viewBox="0 0 16 16"
          className={cn(cls, "text-orange-500")}
          fill="none"
          aria-label={title}
        >
          <title>{title}</title>
          <circle
            cx="8"
            cy="8"
            r="5.2"
            stroke="currentColor"
            strokeWidth="1.4"
          />
          <circle cx="8" cy="2.8" r="1.4" fill="currentColor" />
          <circle cx="3.5" cy="10.6" r="1.4" fill="currentColor" />
          <circle cx="12.5" cy="10.6" r="1.4" fill="currentColor" />
        </svg>
      )
    case "debian":
      return (
        <svg
          viewBox="0 0 16 16"
          className={cn(cls, "text-rose-500")}
          fill="none"
          aria-label={title}
        >
          <title>{title}</title>
          <path
            d="M8.8 13.5C5.2 13.5 2.8 10.9 2.8 7.8c0-3 2.4-5.3 5.4-5.3 2.6 0 4.5 1.8 4.5 4.1 0 2-1.4 3.4-3.2 3.4-1.4 0-2.4-.9-2.4-2.1 0-1 .7-1.7 1.6-1.7.7 0 1.2.4 1.2 1"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      )
    case "centos":
      return (
        <svg
          viewBox="0 0 16 16"
          className={cn(cls, "text-violet-500")}
          fill="none"
          aria-label={title}
        >
          <title>{title}</title>
          <rect
            x="2.5"
            y="2.5"
            width="4.5"
            height="4.5"
            rx="0.8"
            stroke="currentColor"
            strokeWidth="1.3"
          />
          <rect
            x="9"
            y="2.5"
            width="4.5"
            height="4.5"
            rx="0.8"
            stroke="currentColor"
            strokeWidth="1.3"
          />
          <rect
            x="2.5"
            y="9"
            width="4.5"
            height="4.5"
            rx="0.8"
            stroke="currentColor"
            strokeWidth="1.3"
          />
          <rect
            x="9"
            y="9"
            width="4.5"
            height="4.5"
            rx="0.8"
            stroke="currentColor"
            strokeWidth="1.3"
          />
        </svg>
      )
    case "alpine":
      return (
        <svg
          viewBox="0 0 16 16"
          className={cn(cls, "text-sky-500")}
          fill="none"
          aria-label={title}
        >
          <title>{title}</title>
          <path
            d="M2 12L6.5 4.5L9.5 9.5L11.2 7L14 12H2Z"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
        </svg>
      )
    case "arch":
      return (
        <svg
          viewBox="0 0 16 16"
          className={cn(cls, "text-cyan-500")}
          fill="none"
          aria-label={title}
        >
          <title>{title}</title>
          <path
            d="M8 2.2L13.2 13.5C11.4 12.4 9.7 12 8 12C6.3 12 4.6 12.4 2.8 13.5L8 2.2Z"
            stroke="currentColor"
            strokeWidth="1.4"
            strokeLinejoin="round"
          />
        </svg>
      )
    case "macos":
      return (
        <svg
          viewBox="0 0 16 16"
          className={cn(cls, "text-foreground/80")}
          fill="currentColor"
          aria-label={title}
        >
          <title>{title}</title>
          <path d="M10.8 8.4c0-1.4 1.1-2.1 1.2-2.2-.7-1-1.7-1.1-2-1.1-.9-.1-1.7.5-2.1.5-.4 0-1.1-.5-1.9-.5-1 0-1.9.6-2.4 1.4-1 1.8-.3 4.4.7 5.8.5.7 1.1 1.5 1.8 1.5.7 0 1-.5 1.9-.5.9 0 1.1.5 1.9.5.8 0 1.3-.7 1.8-1.4.6-.8.8-1.6.8-1.7-.1 0-1.7-.7-1.7-2.3zM9.4 4.1c.4-.5.7-1.2.6-1.9-.6 0-1.3.4-1.7.9-.4.4-.7 1.1-.6 1.8.7.1 1.3-.3 1.7-.8z" />
        </svg>
      )
    case "windows":
      return (
        <svg
          viewBox="0 0 16 16"
          className={cn(cls, "text-blue-500")}
          fill="currentColor"
          aria-label={title}
        >
          <title>{title}</title>
          <path d="M2 3.3l5.2-.7v5H2V3.3zm5.9-.8L14 1.6v6H7.9v-5.1zM2 8.4h5.2v5L2 12.7V8.4zm5.9 0H14v6l-6.1-.9V8.4z" />
        </svg>
      )
    case "linux":
    default:
      return (
        <svg
          viewBox="0 0 16 16"
          className={cn(cls, "text-muted-foreground")}
          fill="none"
          aria-label={title}
        >
          <title>{title}</title>
          <circle
            cx="8"
            cy="5.2"
            r="2.4"
            stroke="currentColor"
            strokeWidth="1.3"
          />
          <path
            d="M4.2 13.2c0-2.5 1.6-4.4 3.8-4.4s3.8 1.9 3.8 4.4"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinecap="round"
          />
        </svg>
      )
  }
}
