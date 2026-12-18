"use client"

import { memo, useEffect } from "react"
import { Loader2, RefreshCw } from "lucide-react"
import { useTranslations } from "next-intl"
import { Button } from "@/components/ui/button"
import { useDocumentContext } from "@/contexts/document-context"
import { formatConversationTitle } from "@/lib/agent/conversation-title"
import { buildTranscriptTabId } from "@/lib/files/file-workspace-tab"
import type { ConversationToc } from "@/lib/types"
import { TranscriptView } from "@/sessions/components/transcript-view"
import { useConversationToc, useTocLiveSync } from "@/sessions/transcript-toc"

/** 会话上下文快照字符上限，避免超长会话目录撑爆前端上报负载。 */
const MAX_TRANSCRIPT_CONTEXT_CHARS = 64 * 1024

/** 从会话目录精简拼接可供 Agent 阅读的会话文本摘要。 */
function formatTranscriptContextContent(toc: ConversationToc): string {
  const title = formatConversationTitle(toc.summary?.title)
  const metaParts = [
    toc.summary?.agent_type ? `Agent: ${toc.summary.agent_type}` : null,
    toc.summary?.model ? `Model: ${toc.summary.model}` : null,
    toc.summary?.git_branch ? `Branch: ${toc.summary.git_branch}` : null,
    `Turns: ${toc.turns}`,
    `Segments: ${toc.segments.length}`,
  ].filter(Boolean)

  const lines: string[] = []
  if (title) lines.push(`# ${title}`)
  if (metaParts.length > 0) lines.push(metaParts.join(" | "))

  for (const segment of toc.segments) {
    const heading = segment.title?.trim() || `Segment #${segment.index}`
    const statsParts = [
      segment.stats.toolCalls > 0 ? `tools:${segment.stats.toolCalls}` : null,
      segment.stats.errors > 0 ? `errors:${segment.stats.errors}` : null,
      segment.steps > 0 ? `steps:${segment.steps}` : null,
    ].filter(Boolean)
    const suffix = statsParts.length > 0 ? ` (${statsParts.join(", ")})` : ""
    lines.push(`\n## #${segment.index} ${heading}${suffix}`)
  }

  const text = lines.join("\n").trim()
  if (text.length <= MAX_TRANSCRIPT_CONTEXT_CHARS) return text
  return `${text.slice(0, MAX_TRANSCRIPT_CONTEXT_CHARS - 16)}\n...[truncated]`
}

/** 持久化会话的阅读区（会话文件标签与旧版保存下来的会话主标签共用）：取目录后交给正文视图，正文按段取内容。 */
export const TranscriptReader = memo(function TranscriptReader({
  conversationId,
  active = true,
}: {
  conversationId: number
  active?: boolean
}) {
  const t = useTranslations("Folder.chat.messageList")
  const { registerDocument } = useDocumentContext()
  const { toc, error, reload } = useConversationToc(conversationId)
  useTocLiveSync(conversationId)

  useEffect(() => {
    if (!active || !toc) return
    const title =
      formatConversationTitle(toc.summary?.title) ||
      `Transcript #${conversationId}`
    registerDocument({
      id: buildTranscriptTabId(conversationId),
      kind: "transcript",
      title,
      path: null,
      url: null,
      mime: "text/markdown",
      content: formatTranscriptContextContent(toc),
      revision: `${toc.generation}:${toc.source_revision ?? toc.turns}`,
    })
  }, [active, conversationId, registerDocument, toc])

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
