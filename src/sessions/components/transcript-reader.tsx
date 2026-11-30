"use client"

import { memo } from "react"
import { Loader2, RefreshCw } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { TranscriptView } from "@/sessions/components/transcript-view"
import { useConversationToc, useTocLiveSync } from "@/sessions/transcript-toc"

/** 持久化会话的阅读区（会话文件标签与旧版保存下来的会话主标签共用）：取目录后交给正文视图，正文按段取内容。 */
export const TranscriptReader = memo(function TranscriptReader({
  conversationId,
}: {
  conversationId: number
}) {
  const t = useTranslations("Folder.chat.messageList")
  const { toc, error, reload } = useConversationToc(conversationId)
  useTocLiveSync(conversationId)

  if (error) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <Button variant="outline" size="sm" onClick={reload}>
          <RefreshCw className="mr-2 h-4 w-4" />
          {t("errorActionReload")}
        </Button>
      </div>
    )
  }

  if (!toc) {
    return (
      <div className="flex h-full items-center justify-center">
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    )
  }

  return (
    <div className="h-full min-h-0 bg-background ws-transparent-bg">
      <TranscriptView conversationId={conversationId} toc={toc} />
    </div>
  )
})
