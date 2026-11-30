"use client"

import { memo, useMemo, useState, type ReactNode } from "react"
import {
  ChevronRightIcon,
  CircleAlertIcon,
  FilePenLineIcon,
  FileTextIcon,
  GlobeIcon,
  ImageIcon,
  ListTodoIcon,
  MessageCircleQuestionMarkIcon,
  SearchIcon,
  SparklesIcon,
  TerminalIcon,
  UsersIcon,
  WrenchIcon,
} from "lucide-react"
import { useTranslations } from "next-intl"
import {
  Message,
  MessageContent,
  MessageResponse,
} from "@/components/ai-elements/message"
import {
  Reasoning,
  ReasoningContent,
  ReasoningTrigger,
} from "@/components/ai-elements/reasoning"
import { PlanEntriesList } from "@/components/message/cards/plan-card"
import { CodeBlock } from "@/components/ai-elements/lazy-code-block"
import { Terminal } from "@/components/ai-elements/terminal"
import { ToolOutput } from "@/components/ai-elements/tool"
import { UnifiedDiffPreview } from "@/components/diff/unified-diff-preview"
import { CollapsibleUserMessage } from "@/components/message/user/collapsible-user-message"
import {
  UserImageAttachments,
  type UserImageDisplay,
} from "@/components/message/user/user-image-attachments"
import { toErrorMessage } from "@/lib/app-error"
import { generateUnifiedDiff } from "@/lib/git/unified-diff-generator"
import type {
  ContentBlock,
  ImageData,
  SessionPart,
  ToolDetail,
} from "@/lib/types"
import { cn } from "@/lib/utils"
import { isResultPart, isToolPart } from "@/sessions/exchanges"
import { loadRawTurns } from "@/sessions/transcript-toc"

/** 一块内容与它所在的轮（取原文时按轮读）。 */
export interface PlacedPart {
  entry: number
  part: SessionPart
  /** 同一轮里同种文字块的第几个（取原文后据此找回全文）。 */
  ordinal: number
}

export interface PartSource {
  conversationId: number
  generation: number
}

const ICON = "size-3.5 shrink-0 text-muted-foreground"

/** 按声明的种类给图标，不认工具名。 */
function kindIcon(kind: string): ReactNode {
  switch (kind) {
    case "command":
      return <TerminalIcon className={ICON} />
    case "edit":
      return <FilePenLineIcon className={ICON} />
    case "read":
      return <FileTextIcon className={ICON} />
    case "search":
      return <SearchIcon className={ICON} />
    case "fetch":
      return <GlobeIcon className={ICON} />
    case "plan":
      return <ListTodoIcon className={ICON} />
    case "question":
      return <MessageCircleQuestionMarkIcon className={ICON} />
    case "delegate":
      return <UsersIcon className={ICON} />
    case "skill":
      return <SparklesIcon className={ICON} />
    default:
      return <WrenchIcon className={ICON} />
  }
}

/** 工具组摘要用的分类（沿用 `Folder.chat.contentParts.toolGroup` 的文案）。 */
const GROUP_KIND: Record<string, GroupKind> = {
  command: "command",
  edit: "edit",
  read: "read",
  search: "search",
  fetch: "fetch",
  plan: "todo",
  delegate: "task",
  think: "think",
}
const GROUP_ORDER = [
  "search",
  "read",
  "edit",
  "command",
  "fetch",
  "task",
  "todo",
  "think",
  "other",
] as const
type GroupKind = (typeof GROUP_ORDER)[number]

/** 自成一张卡、不并进工具组的种类。 */
const STANDALONE = new Set(["plan", "question", "delegate"])

function shortPath(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path
}

/** 截断写明：还剩多少字，点了取这一轮的原文。 */
function CutNotice({
  cut,
  onShowAll,
  loading,
}: {
  cut: number
  onShowAll: () => void
  loading: boolean
}) {
  const t = useTranslations("Folder.sessionViewer")
  return (
    <div className="mt-1 flex items-center gap-2 text-[11px] text-muted-foreground">
      <span>{t("partCut", { count: cut })}</span>
      <button
        type="button"
        disabled={loading}
        onClick={onShowAll}
        className="underline-offset-2 hover:text-foreground hover:underline disabled:opacity-60"
      >
        {loading ? t("partLoading") : t("partShowAll")}
      </button>
    </div>
  )
}

/** 取原文里同种文字块的第 `ordinal` 个。 */
function rawText(
  blocks: ContentBlock[],
  kind: "text" | "thinking",
  ordinal: number
): string | null {
  const texts = blocks.filter(
    (block): block is ContentBlock & { type: "text" | "thinking" } =>
      block.type === kind && block.text.trim() !== ""
  )
  return texts[ordinal]?.text ?? null
}

/** 被截断的文字：点「显示全部」后换成原文。 */
function useFullText(source: PartSource, placed: PlacedPart) {
  const [full, setFull] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const kind = placed.part.kind === "thinking" ? "thinking" : "text"
  const load = () => {
    setLoading(true)
    loadRawTurns(source.conversationId, source.generation, [placed.entry])
      .then((turns) => {
        const text = turns[0] && rawText(turns[0].blocks, kind, placed.ordinal)
        if (text) setFull(text)
      })
      .catch((reason) => setError(toErrorMessage(reason)))
      .finally(() => setLoading(false))
  }
  return { text: full ?? placed.part.text ?? "", full, loading, error, load }
}

function PartError({ error }: { error: string }) {
  const t = useTranslations("Folder.sessionViewer")
  return (
    <p className="text-[11px] text-destructive">
      {t("partLoadFailed", { error })}
    </p>
  )
}

/** 提问：用户的文字（多段合在一起）。 */
export const PromptParts = memo(function PromptParts({
  source,
  parts,
}: {
  source: PartSource
  parts: PlacedPart[]
}) {
  const texts = parts.filter((placed) => placed.part.kind === "text")
  const images = parts.filter((placed) => placed.part.kind === "image")
  return (
    <Message from="user">
      <MessageContent>
        {texts.map((placed) => (
          <PromptText key={placed.ordinal} source={source} placed={placed} />
        ))}
        {images.length > 0 && <ImageParts source={source} parts={images} />}
      </MessageContent>
    </Message>
  )
})

/** 原文里每个图片块（贴的图、生成的图）按出现顺序；生成失败的没有图，记 null。 */
function rawImages(blocks: ContentBlock[]): (ImageData | null)[] {
  return blocks.flatMap((block) =>
    block.type === "image"
      ? [block]
      : block.type === "image_generation"
        ? [block.image ?? null]
        : []
  )
}

function toDisplay(images: ImageData[]): UserImageDisplay[] {
  return images.map((image, index) => ({
    ...image,
    name: `image-${index + 1}.${image.mime_type.split("/")[1] ?? "png"}`,
  }))
}

/** 图片：Part 里不带图，先显示张数（生成图附提示词），点了按轮取原文里对应序号的图。 */
function ImageParts({
  source,
  parts,
}: {
  source: PartSource
  parts: PlacedPart[]
}) {
  const t = useTranslations("Folder.sessionViewer")
  const [images, setImages] = useState<ImageData[] | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const prompts = parts.flatMap((placed) => placed.part.text ?? [])
  const load = () => {
    setLoading(true)
    const entries = [...new Set(parts.map((placed) => placed.entry))]
    loadRawTurns(source.conversationId, source.generation, entries)
      .then((turns) => {
        const byEntry = new Map(
          entries.map((entry) => [
            entry,
            rawImages(
              turns
                .filter((turn) => turn.entry === entry)
                .flatMap((turn) => turn.blocks)
            ),
          ])
        )
        setImages(
          parts.flatMap(
            (placed) => byEntry.get(placed.entry)?.[placed.ordinal] ?? []
          )
        )
      })
      .catch((reason) => setError(toErrorMessage(reason)))
      .finally(() => setLoading(false))
  }
  return (
    <div className="space-y-1">
      {prompts.map((prompt, index) => (
        <p key={index} className="text-xs text-muted-foreground">
          {prompt}
        </p>
      ))}
      {images ? (
        <UserImageAttachments images={toDisplay(images)} />
      ) : (
        <button
          type="button"
          disabled={loading}
          onClick={load}
          className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground disabled:opacity-60"
        >
          <ImageIcon className="size-3.5" />
          {loading
            ? t("partLoading")
            : t("partImages", { count: parts.length })}
        </button>
      )}
      {error && <PartError error={error} />}
    </div>
  )
}

function PromptText({
  source,
  placed,
}: {
  source: PartSource
  placed: PlacedPart
}) {
  const { text, full, loading, error, load } = useFullText(source, placed)
  return (
    <>
      <CollapsibleUserMessage text={text} />
      {!full && (placed.part.cut ?? 0) > 0 && (
        <CutNotice cut={placed.part.cut!} onShowAll={load} loading={loading} />
      )}
      {error && <PartError error={error} />}
    </>
  )
}

/** Agent 的一段正文（回答或过程里的话）。 */
export const TextPart = memo(function TextPart({
  source,
  placed,
}: {
  source: PartSource
  placed: PlacedPart
}) {
  const { text, full, loading, error, load } = useFullText(source, placed)
  const role = placed.part.role === "assistant" ? "assistant" : "system"
  return (
    <Message from={role}>
      <MessageContent>
        <MessageResponse>{text}</MessageResponse>
        {!full && (placed.part.cut ?? 0) > 0 && (
          <CutNotice
            cut={placed.part.cut!}
            onShowAll={load}
            loading={loading}
          />
        )}
        {error && <PartError error={error} />}
      </MessageContent>
    </Message>
  )
})

function ThinkingPart({
  source,
  placed,
}: {
  source: PartSource
  placed: PlacedPart
}) {
  const { text, full, loading, error, load } = useFullText(source, placed)
  return (
    <Reasoning isStreaming={false} expandable>
      <ReasoningTrigger />
      <ReasoningContent>{text}</ReasoningContent>
      {!full && (placed.part.cut ?? 0) > 0 && (
        <CutNotice cut={placed.part.cut!} onShowAll={load} loading={loading} />
      )}
      {error && <PartError error={error} />}
    </Reasoning>
  )
}

interface ToolItem {
  call: PlacedPart
  result: PlacedPart | null
}

/** 点开后显示的原文：声明过的工具带 `berth.detail`，没声明的只有参数原文。 */
interface ToolRaw {
  detail: ToolDetail | null
  input: string | null
  output: string | null
  isError: boolean
  images: ImageData[]
}

const DETAIL_META_KEY = "berth.detail"

/** 从这次调用与结果所在的几轮原文里取出调用参数、声明详情与结果。 */
function toolRawOf(blocks: ContentBlock[], call: string | undefined): ToolRaw {
  const raw: ToolRaw = {
    detail: null,
    input: null,
    output: null,
    isError: false,
    images: [],
  }
  for (const block of blocks) {
    if (block.type === "tool_use" && block.tool_use_id === call) {
      raw.input = block.input_preview
      raw.detail =
        (block.meta?.[DETAIL_META_KEY] as ToolDetail | undefined) ?? null
    } else if (block.type === "tool_result" && block.tool_use_id === call) {
      raw.output = block.output_preview
      raw.isError = block.is_error
      raw.images = block.images ?? []
    }
  }
  return raw
}

/** 参数原文：是 JSON 就缩进排版。 */
function prettyInput(input: string): string {
  try {
    return JSON.stringify(JSON.parse(input), null, 2)
  } catch {
    return input
  }
}

/** 结果按 markdown 显示的种类（提问的回答、子 Agent 的汇报）。 */
const MARKDOWN_RESULT = new Set(["question", "delegate"])

/** 按声明的种类与字段显示，不读各家参数格式。 */
function ToolRawBody({ kind, raw }: { kind: string; raw: ToolRaw }) {
  const { detail } = raw
  return (
    <div className="space-y-2">
      {detail ? (
        <>
          {detail.commands?.map((command, index) => (
            <CodeBlock key={`c${index}`} code={command} language="bash" />
          ))}
          {detail.edits?.map((edit, index) => {
            const diff = generateUnifiedDiff(
              edit.old,
              edit.new,
              edit.path ?? undefined
            )
            return diff ? (
              <UnifiedDiffPreview
                key={`e${index}`}
                diffText={diff}
                clickableFilePath
              />
            ) : null
          })}
          {detail.patches?.map((patch, index) => (
            <UnifiedDiffPreview
              key={`p${index}`}
              diffText={patch}
              clickableFilePath
            />
          ))}
          {detail.texts?.map((text, index) => (
            <MessageResponse key={`t${index}`}>{text}</MessageResponse>
          ))}
        </>
      ) : (
        raw.input && (
          <pre className="max-h-60 overflow-auto rounded-md bg-muted/50 p-2 text-xs whitespace-pre-wrap break-all">
            {prettyInput(raw.input)}
          </pre>
        )
      )}
      {raw.output &&
        (kind === "command" && !raw.isError ? (
          <Terminal output={raw.output} className="max-h-80" />
        ) : MARKDOWN_RESULT.has(kind) && !raw.isError ? (
          <MessageResponse>{raw.output}</MessageResponse>
        ) : (
          <ToolOutput
            output={raw.isError ? undefined : raw.output}
            errorText={raw.isError ? raw.output : undefined}
          />
        ))}
      {raw.images.length > 0 && (
        <UserImageAttachments images={toDisplay(raw.images)} />
      )}
    </div>
  )
}

/** 一次工具调用：标题、路径、增删行数；点开按这一轮与结果那一轮的位置取原文，按声明的种类显示。 */
const ToolPartCard = memo(function ToolPartCard({
  source,
  item,
}: {
  source: PartSource
  item: ToolItem
}) {
  const t = useTranslations("Folder.sessionViewer")
  const { call, result } = item
  const part = call.part
  const [open, setOpen] = useState(false)
  const [raw, setRaw] = useState<ToolRaw | null>(null)
  const [error, setError] = useState<string | null>(null)
  const failed = result?.part.kind === "error"
  const title = part.title ?? part.tool ?? t("partTool")
  const paths = part.paths ?? []
  const pathHint =
    paths.length > 0 && !title.includes(shortPath(paths[0]))
      ? paths.length > 1
        ? `${shortPath(paths[0])} +${paths.length - 1}`
        : shortPath(paths[0])
      : null

  const expand = () => {
    const next = !open
    setOpen(next)
    if (!next || raw) return
    const entries = [call.entry]
    if (result && result.entry !== call.entry) entries.push(result.entry)
    loadRawTurns(source.conversationId, source.generation, entries)
      .then((turns) =>
        setRaw(
          toolRawOf(
            turns.flatMap((turn) => turn.blocks),
            part.call
          )
        )
      )
      .catch((reason) => setError(toErrorMessage(reason)))
  }

  return (
    <div className="rounded-md border border-border/60">
      <button
        type="button"
        aria-expanded={open}
        onClick={expand}
        className="flex w-full min-w-0 items-center gap-2 px-3 py-2 text-left text-xs hover:bg-muted/50"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            "size-3 shrink-0 text-muted-foreground transition-transform",
            open && "rotate-90"
          )}
        />
        {kindIcon(part.kind)}
        <span className="min-w-0 flex-1 truncate font-mono">{title}</span>
        {pathHint && (
          <span
            className="max-w-48 shrink-0 truncate text-muted-foreground"
            title={paths.join("\n")}
          >
            {pathHint}
          </span>
        )}
        {(part.added != null || part.removed != null) && (
          <span className="shrink-0 font-mono tabular-nums">
            <span className="text-emerald-600 dark:text-emerald-400">
              +{part.added ?? 0}
            </span>{" "}
            <span className="text-red-600 dark:text-red-400">
              −{part.removed ?? 0}
            </span>
          </span>
        )}
        {part.background && (
          <span className="shrink-0 rounded bg-muted px-1 text-[10px] text-muted-foreground">
            {t("partBackground")}
          </span>
        )}
        {failed && (
          <CircleAlertIcon
            aria-label={t("partFailed")}
            className="size-3.5 shrink-0 text-destructive"
          />
        )}
      </button>
      {part.plan && part.plan.length > 0 && (
        <div className="px-3 pb-2">
          <PlanEntriesList
            entries={part.plan.map((entry) => ({
              content: entry.text,
              status: entry.status ?? "pending",
              priority: "medium",
            }))}
          />
        </div>
      )}
      {open && (
        <div className="space-y-1 border-t border-border/60 px-3 py-2">
          {error ? (
            <PartError error={error} />
          ) : raw ? (
            <ToolRawBody kind={part.kind} raw={raw} />
          ) : (
            <>
              {part.text && (
                <pre className="max-h-60 overflow-auto text-xs whitespace-pre-wrap">
                  {part.text}
                </pre>
              )}
              <p className="text-[11px] text-muted-foreground">
                {t("partLoading")}
              </p>
            </>
          )}
        </div>
      )}
    </div>
  )
})

/** 连续几次工具调用收成一行摘要，点开逐个列出（与原来的工具组一致）。 */
function ToolRun({ source, items }: { source: PartSource; items: ToolItem[] }) {
  const t = useTranslations("Folder.chat.contentParts.toolGroup")
  const [open, setOpen] = useState(false)
  const counts = new Map<GroupKind, number>()
  let errors = 0
  for (const { call, result } of items) {
    const kind = GROUP_KIND[call.part.kind] ?? "other"
    counts.set(kind, (counts.get(kind) ?? 0) + 1)
    if (result?.part.kind === "error") errors += 1
  }
  const phrases = GROUP_ORDER.filter((kind) => counts.has(kind)).map((kind) =>
    t(kind, { count: counts.get(kind)! })
  )
  const joiner = t("joiner")
  return (
    <div className="w-full">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className="inline-flex max-w-full items-center gap-1.5 rounded-full bg-muted/60 px-3.5 py-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
      >
        <ChevronRightIcon
          aria-hidden="true"
          className={cn(
            "size-3 shrink-0 opacity-60 transition-transform",
            open && "rotate-90"
          )}
        />
        <span className="min-w-0 truncate">
          {phrases.join(joiner)}
          {errors > 0 && (
            <span className="text-destructive">
              {joiner}
              {t("errorSuffix", { count: errors })}
            </span>
          )}
        </span>
      </button>
      {open && (
        <div className="mt-3 w-full space-y-2">
          {items.map((item) => (
            <ToolPartCard
              key={`${item.call.entry}:${item.call.part.call ?? item.call.ordinal}`}
              source={source}
              item={item}
            />
          ))}
        </div>
      )}
    </div>
  )
}

/**
 * 过程：按顺序显示正文、思考与工具调用。连续的工具调用收成一行，结果配回调用（按调用 id），
 * 配不上的结果单独成卡。
 */
export const ProcessParts = memo(function ProcessParts({
  source,
  parts,
}: {
  source: PartSource
  parts: PlacedPart[]
}) {
  const t = useTranslations("Folder.sessionViewer")
  const nodes = useMemo(() => {
    const results = new Map<string, PlacedPart>()
    const calls = new Set<string>()
    for (const placed of parts) {
      if (isResultPart(placed.part) && placed.part.call)
        results.set(placed.part.call, placed)
      if (isToolPart(placed.part) && placed.part.call)
        calls.add(placed.part.call)
    }
    const out: ReactNode[] = []
    let run: ToolItem[] = []
    const flush = () => {
      if (run.length === 0) return
      const items = run
      run = []
      out.push(
        <ToolRun
          key={`run-${items[0].call.entry}-${items[0].call.ordinal}-${items[0].call.part.call}`}
          source={source}
          items={items}
        />
      )
    }
    for (const placed of parts) {
      const { part } = placed
      const key = `${placed.entry}-${part.kind}-${placed.ordinal}-${part.call ?? ""}`
      if (isToolPart(part)) {
        const item = {
          call: placed,
          result: (part.call && results.get(part.call)) || null,
        }
        if (STANDALONE.has(part.kind)) {
          flush()
          out.push(<ToolPartCard key={key} source={source} item={item} />)
        } else {
          run.push(item)
        }
        continue
      }
      if (isResultPart(part)) {
        if (part.call && calls.has(part.call)) continue
        flush()
        out.push(
          <ToolPartCard
            key={key}
            source={source}
            item={{
              call: { ...placed, part: { ...part, title: t("partResult") } },
              result: placed,
            }}
          />
        )
        continue
      }
      flush()
      if (part.kind === "thinking") {
        out.push(<ThinkingPart key={key} source={source} placed={placed} />)
      } else if (part.kind === "image") {
        out.push(<ImageParts key={key} source={source} parts={[placed]} />)
      } else {
        out.push(<TextPart key={key} source={source} placed={placed} />)
      }
    }
    flush()
    return out
  }, [parts, source, t])
  return <div className="space-y-4">{nodes}</div>
})
