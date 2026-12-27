import { useCallback } from "react"
import { useTranslations } from "next-intl"
import {
  toLocalizedErrorMessage,
  type AppErrorTranslator,
} from "@/lib/app-error"

/** 插件调用出错时给用户看的文字：那台设备离线、没装、版本不同时说明原因（`PluginViews.problem`）。 */
export function usePluginErrorText(): (error: unknown) => string {
  const t = useTranslations("PluginViews")
  return useCallback(
    (error) => toLocalizedErrorMessage(error, t as AppErrorTranslator),
    [t]
  )
}
