"use client"

import { Component, type ErrorInfo, type ReactNode } from "react"
import { AlertTriangle, RotateCcw } from "lucide-react"
import { useTranslations } from "next-intl"
import { RemoteDeviceVersionNotice } from "@/components/devices/remote-device-version-notice"
import { Button } from "@/components/ui/button"
import { isChunkLoadError, reportChunkLoadError } from "@/lib/chunk-load-error"
import { recordError } from "@/lib/diagnostics/timeline"
import { confirmDialog } from "@/lib/platform"

type PanelErrorBoundaryProps = {
  children: ReactNode
  /** 切换视图或项目时自动清除错误态，避免卡在旧错误里。 */
  resetKey?: string | number | null
  /** 日志标签，便于区分出错面板。 */
  label?: string
  /** 当前面板归属的目录 id；若是远程设备项目且版本不一致，会自动附带版本警示。 */
  folderId?: number | null
  /** 自定义降级视图（不传则使用内置报错卡片）。 */
  fallback?: ReactNode
}

type PanelErrorBoundaryState = {
  error: Error | null
}

function PanelErrorFallback({
  error,
  folderId,
  onRetry,
}: {
  error: Error
  folderId?: number | null
  onRetry: () => void
}) {
  const t = useTranslations("PanelError")
  const detail = error.message?.trim() || String(error)

  const handleRetry = async () => {
    if (!isChunkLoadError(error)) {
      onRetry()
      return
    }
    // iOS Safari 重载时不弹 beforeunload 确认框，所以先问一次有没有未保存内容
    const unsaved = !window.dispatchEvent(
      new Event("beforeunload", { cancelable: true })
    )
    if (unsaved && !(await confirmDialog(t("reloadUnsaved")))) return
    window.location.reload()
  }

  return (
    <div
      role="alert"
      data-panel-error-fallback
      className="flex h-full min-h-0 flex-col items-start justify-center gap-3 overflow-auto p-4 text-left"
    >
      <div className="flex w-full max-w-md flex-col gap-2.5 rounded-lg border border-destructive/30 bg-destructive/5 p-3.5">
        <div className="flex items-center gap-2 text-sm font-medium text-destructive">
          <AlertTriangle aria-hidden="true" className="size-4 shrink-0" />
          <span>{t("title")}</span>
        </div>
        <p className="text-xs leading-relaxed text-muted-foreground">
          {t("hint")}
        </p>
        <RemoteDeviceVersionNotice folderId={folderId} />
        <p
          data-panel-error-detail
          className="break-all rounded bg-muted/70 px-2 py-1.5 font-mono text-[11px] text-foreground/80"
        >
          {detail}
        </p>
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-panel-error-retry
            onClick={() => void handleRetry()}
            className="h-7 gap-1.5 px-2.5 text-xs"
          >
            <RotateCcw aria-hidden="true" className="size-3" />
            {t("retry")}
          </Button>
        </div>
      </div>
    </div>
  )
}

/**
 * 局部面板错误边界：捕获子树渲染异常并在原地显示报错与重试入口，
 * 防止单个侧栏视图 / 群组 / 远端面板异常导致整个工作台白屏。
 */
export class PanelErrorBoundary extends Component<
  PanelErrorBoundaryProps,
  PanelErrorBoundaryState
> {
  state: PanelErrorBoundaryState = { error: null }

  static getDerivedStateFromError(error: Error): PanelErrorBoundaryState {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    const tag = this.props.label
      ? `[PanelErrorBoundary:${this.props.label}]`
      : "[PanelErrorBoundary]"
    console.error(tag, error, info.componentStack)
    recordError(error)
    reportChunkLoadError(error)
  }

  componentDidUpdate(prevProps: PanelErrorBoundaryProps) {
    if (this.state.error && this.props.resetKey !== prevProps.resetKey) {
      this.setState({ error: null })
    }
  }

  private handleRetry = () => {
    this.setState({ error: null })
  }

  render() {
    if (this.state.error) {
      if (this.props.fallback !== undefined) {
        return this.props.fallback
      }
      return (
        <PanelErrorFallback
          error={this.state.error}
          folderId={this.props.folderId}
          onRetry={this.handleRetry}
        />
      )
    }
    return this.props.children
  }
}
