/** 组网知识库：本地读取已授权文本，在线提交版本化修改。 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { randomUUID } from "@/lib/utils"
import {
  canWriteTextLibrary,
  getHubSessionKey,
  hasTextLibrary,
  hubSyncDeleteItem,
  hubSyncGetItem,
  hubSyncList,
  hubSyncPutItem,
  hubSyncRefresh,
  hubSyncStatus,
  mergeCatalogSnapshotMonotonic,
  subscribeHubSyncCatalogSynced,
  subscribeHubSyncChanges,
  subscribeHubSyncStatus,
  type HubSyncStatus,
  type HubSyncWriteResult,
  type SyncItemHeader,
} from "@/lib/transport"

/** 轻量摘要最大字符数上限，确保目录流保持极低体积。 */
export const MAX_SHARED_NOTE_EXCERPT_CHARS = 200

/** `knowledge` 轻量目录元数据（随目录流推送，绝不含正文）。 */
export interface SharedNoteMeta {
  title: string
  /** 可选轻量目录路径/分组，如 `"architecture/sync"`。 */
  folder?: string
  tags: string[]
  /** 简短摘要（严格限制 `<= 200` 字符）。 */
  excerpt?: string
  /** 原件在资料目录里的相对路径（ADR-003）；有它的来源文章在列表里点开即打开原件。 */
  file?: string
  updatedAt: number
}

/** `knowledge` 正文载荷（优先读取已缓存的最新版本）。 */
export interface SharedNoteBody {
  /** 完整笔记正文（Markdown）。 */
  markdown: string
}

/** 目录列表消费的轻量笔记摘要（0 正文下载）。 */
export interface SharedNoteSummary {
  id: string
  revision: number
  seq: number
  title: string
  folder: string | null
  tags: string[]
  excerpt: string | null
  /** 见 `SharedNoteMeta.file`。 */
  file?: string
  updatedAt: number
  updatedBy: string
}

/** 按需加载的单条共享笔记详情（保留完整原始 `rawMeta` / `rawBody` 以便字段级合并，不丢扩展字段）。 */
export interface SharedNoteDetail {
  summary: SharedNoteSummary
  body: SharedNoteBody
  /** 原始完整 `meta` 对象（含未知扩展嵌套字段）。 */
  rawMeta: Record<string, unknown>
  /** 原始完整 `body` 对象（含未知扩展嵌套字段）。 */
  rawBody: Record<string, unknown>
  /** 是否来自本地有界 LRU 缓存。 */
  fromCache: boolean
  /** 是否命中服务端 `304 Not Modified`（0 正文传输）。 */
  notModified: boolean
}

/** 本地轻量目录瞬时筛选条件（不触发任何网络请求）。 */
export interface SharedKnowledgeFilter {
  /** 按目录分组筛选（匹配该目录及其子目录）。 */
  folder?: string | null
  /** 按单个标签筛选（忽略大小写）。 */
  tag?: string | null
  /** 界面搜索还会匹配本地已缓存正文。 */
  query?: string | null
}

/** 显式创建共享笔记参数。 */
export interface CreateSharedNoteInput {
  /** 可选稳定 ID；省略时自动生成 `note_<uuid>`。 */
  id?: string
  title: string
  folder?: string | null
  tags?: string[]
  excerpt?: string | null
  markdown: string
}

/** 乐观锁更新共享笔记参数。 */
export interface UpdateSharedNoteInput {
  id: string
  /** 乐观锁基准版本号（必须与 Hub 当前版本一致）。 */
  baseRev: number
  title: string
  folder?: string | null
  tags?: string[]
  excerpt?: string | null
  /**
   * 可选新正文；省略（仅修改标题/目录/标签）时会先按需读回当前正文原样保留，
   * 避免将正文覆盖为空。
   */
  markdown?: string
  /** 可选调用方已持有的原始完整 `meta`（省略时自动按需读取以保留扩展字段）。 */
  baseMeta?: Record<string, unknown>
  /** 可选调用方已持有的原始完整 `body`（省略时自动按需读取以保留扩展字段）。 */
  baseBody?: Record<string, unknown>
}

/** 生成稳定共享笔记 ID（`note_<uuid>`）。 */
export function generateSharedNoteId(): string {
  return `note_${randomUUID()}`
}

/** 归一化轻量目录路径（兼容 `\`，去掉首尾 `/` 与重复斜杠）。 */
export function normalizeNoteFolder(folder?: string | null): string | null {
  if (!folder) return null
  const segments = folder
    .replace(/\\/g, "/")
    .split("/")
    .map((s) => s.trim())
    .filter(Boolean)
  return segments.length > 0 ? segments.join("/") : null
}

/** 知识库侧栏多层目录树节点。 */
export interface KnowledgeFolderNode {
  /** 完整归一化路径（例如 `"architecture/sync"`），用作唯一键与展开状态键。 */
  path: string
  /** 当前层级目录名（例如 `"sync"`）。 */
  name: string
  /** 子目录列表（按目录名排序）。 */
  children: KnowledgeFolderNode[]
  /** 直接位于当前目录下的笔记。 */
  notes: SharedNoteSummary[]
  /** 当前目录及其所有子目录下的笔记总数。 */
  totalNotes: number
}

/** 知识库侧栏多层目录树。 */
export interface KnowledgeFolderTree {
  folders: KnowledgeFolderNode[]
  rootNotes: SharedNoteSummary[]
}

/** 现有目录（含各级父目录）的完整路径，排序去重；供编辑器选择所在目录。 */
export function listKnowledgeFolders(
  notes: readonly SharedNoteSummary[]
): string[] {
  const paths = new Set<string>()
  for (const note of notes) {
    const segments = normalizeNoteFolder(note.folder)?.split("/") ?? []
    segments.forEach((_, i) => paths.add(segments.slice(0, i + 1).join("/")))
  }
  return [...paths].sort((a, b) => a.localeCompare(b))
}

/** 将扁平笔记摘要列表按 `folder` 的 `/` 路径段构建为多层目录树。 */
export function buildKnowledgeFolderTree(
  notes: readonly SharedNoteSummary[]
): KnowledgeFolderTree {
  interface MutableNode {
    path: string
    name: string
    children: Map<string, MutableNode>
    notes: SharedNoteSummary[]
    totalNotes: number
  }

  const rootChildren = new Map<string, MutableNode>()
  const rootNotes: SharedNoteSummary[] = []

  for (const note of notes) {
    const normalized = normalizeNoteFolder(note.folder)
    if (!normalized) {
      rootNotes.push(note)
      continue
    }
    const segments = normalized.split("/")
    let level = rootChildren
    let currentPath = ""
    let leaf: MutableNode | null = null
    for (const segment of segments) {
      currentPath = currentPath ? `${currentPath}/${segment}` : segment
      let node = level.get(segment)
      if (!node) {
        node = {
          path: currentPath,
          name: segment,
          children: new Map(),
          notes: [],
          totalNotes: 0,
        }
        level.set(segment, node)
      }
      node.totalNotes += 1
      leaf = node
      level = node.children
    }
    if (leaf) {
      leaf.notes.push(note)
    }
  }

  const finalize = (map: Map<string, MutableNode>): KnowledgeFolderNode[] =>
    Array.from(map.values())
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((node) => ({
        path: node.path,
        name: node.name,
        children: finalize(node.children),
        notes: node.notes,
        totalNotes: node.totalNotes,
      }))

  return {
    folders: finalize(rootChildren),
    rootNotes,
  }
}

/** 去重并清洗标签列表。 */
export function normalizeNoteTags(tags?: readonly string[] | null): string[] {
  if (!tags || tags.length === 0) return []
  const seen = new Set<string>()
  const result: string[] = []
  for (const raw of tags) {
    const trimmed = raw.trim()
    if (!trimmed) continue
    const key = trimmed.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(trimmed)
  }
  return result
}

function truncateExcerpt(text: string): string | undefined {
  const collapsed = text.replace(/\s+/g, " ").trim()
  if (!collapsed) return undefined
  const chars = Array.from(collapsed)
  if (chars.length <= MAX_SHARED_NOTE_EXCERPT_CHARS) {
    return collapsed
  }
  return chars.slice(0, MAX_SHARED_NOTE_EXCERPT_CHARS).join("")
}

/**
 * 从 Markdown 正文（或显式摘要）生成严格不超过 200 字符的轻量摘要。
 */
export function buildNoteExcerpt(
  markdown: string,
  explicitExcerpt?: string | null
): string | undefined {
  if (explicitExcerpt && explicitExcerpt.trim()) {
    return truncateExcerpt(explicitExcerpt)
  }
  const plain = markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/[*_~`>#-]/g, " ")
  return truncateExcerpt(plain)
}

function headerToSummary(
  header: SyncItemHeader<SharedNoteMeta>
): SharedNoteSummary {
  const meta = header.meta
  const title = meta?.title?.trim() || header.id
  return {
    id: header.id,
    revision: header.revision,
    seq: header.seq,
    title,
    folder: normalizeNoteFolder(meta?.folder),
    tags: normalizeNoteTags(meta?.tags),
    excerpt: meta?.excerpt ? (truncateExcerpt(meta.excerpt) ?? null) : null,
    ...(typeof meta?.file === "string" && meta.file.trim()
      ? { file: meta.file.trim() }
      : {}),
    updatedAt: meta?.updatedAt ?? header.updated_at,
    updatedBy: header.updated_by,
  }
}

/**
 * 在本地轻量目录中瞬时筛选共享笔记（0 正文下载、0 网络请求）。
 */
export function filterSharedNoteSummaries(
  headers: SyncItemHeader<SharedNoteMeta>[],
  filter?: SharedKnowledgeFilter | null
): SharedNoteSummary[] {
  const folderFilter = normalizeNoteFolder(filter?.folder)
  const tagFilter = filter?.tag?.trim().toLowerCase() || null
  const queryFilter = filter?.query?.trim().toLowerCase() || null

  const list: SharedNoteSummary[] = []
  for (const header of headers) {
    if (header.deleted) continue
    const summary = headerToSummary(header)

    if (folderFilter) {
      const folder = summary.folder
      if (
        !folder ||
        (folder !== folderFilter && !folder.startsWith(`${folderFilter}/`))
      ) {
        continue
      }
    }

    if (
      tagFilter &&
      !summary.tags.some((tag) => tag.toLowerCase() === tagFilter)
    ) {
      continue
    }

    if (queryFilter) {
      const haystacks = [
        summary.title,
        summary.excerpt ?? "",
        summary.folder ?? "",
        ...summary.tags,
      ]
      if (!haystacks.some((text) => text.toLowerCase().includes(queryFilter))) {
        continue
      }
    }

    list.push(summary)
  }

  list.sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return b.updatedAt - a.updatedAt
    return a.id.localeCompare(b.id)
  })
  return list
}

/** 本地优先，尚未同步的正文按需读取。 */
export async function loadSharedNote(
  id: string
): Promise<SharedNoteDetail | null> {
  const read = await hubSyncGetItem<SharedNoteBody, SharedNoteMeta>(
    "knowledge",
    id
  )
  if (!read?.item || read.item.deleted) return null
  const rawMeta =
    read.item.meta && typeof read.item.meta === "object"
      ? ({
          ...(read.item.meta as unknown as Record<string, unknown>),
        } as Record<string, unknown>)
      : {}
  const rawBody =
    read.item.body && typeof read.item.body === "object"
      ? ({
          ...(read.item.body as unknown as Record<string, unknown>),
        } as Record<string, unknown>)
      : {}
  const markdown = typeof rawBody.markdown === "string" ? rawBody.markdown : ""
  return {
    summary: headerToSummary(read.item),
    body: { markdown },
    rawMeta,
    rawBody,
    fromCache: read.fromCache,
    notModified: read.notModified,
  }
}

/** 显式创建共享笔记（`baseRev = 0`，直写 Hub，不动任何本地仓库文件）。 */
export async function createSharedNote(
  input: CreateSharedNoteInput
): Promise<HubSyncWriteResult<SharedNoteMeta>> {
  const title = input.title.trim()
  if (!title) {
    throw new Error("笔记标题不能为空")
  }
  const id = input.id?.trim() || generateSharedNoteId()
  const folder = normalizeNoteFolder(input.folder)
  const excerpt = buildNoteExcerpt(input.markdown, input.excerpt)
  const meta: SharedNoteMeta = {
    title,
    ...(folder ? { folder } : {}),
    tags: normalizeNoteTags(input.tags),
    ...(excerpt ? { excerpt } : {}),
    updatedAt: Date.now(),
  }

  return hubSyncPutItem<SharedNoteMeta>({
    kind: "knowledge",
    id,
    baseRev: 0,
    meta,
    body: { markdown: input.markdown } satisfies SharedNoteBody,
  })
}

/**
 * 乐观锁更新共享笔记（透传 `Conflict` 与离线只读错误，绝不静默覆盖）。
 *
 * 严格基于原始完整 `rawMeta` / `rawBody` 做字段级合并，保留所有未改动字段与未知扩展嵌套字段。
 */
export async function updateSharedNote(
  input: UpdateSharedNoteInput
): Promise<HubSyncWriteResult<SharedNoteMeta>> {
  const title = input.title.trim()
  if (!title) {
    throw new Error("笔记标题不能为空")
  }

  let baseMeta = input.baseMeta
  let baseBody = input.baseBody
  if (!baseMeta || !baseBody || typeof input.markdown !== "string") {
    const existing = await loadSharedNote(input.id)
    if (!baseMeta) baseMeta = existing?.rawMeta ?? {}
    if (!baseBody) baseBody = existing?.rawBody ?? {}
  }

  const markdown =
    typeof input.markdown === "string"
      ? input.markdown
      : typeof baseBody.markdown === "string"
        ? baseBody.markdown
        : ""

  const mergedMeta: Record<string, unknown> = {
    ...baseMeta,
    title,
    updatedAt: Date.now(),
  }

  if (input.folder !== undefined) {
    const folder = normalizeNoteFolder(input.folder)
    if (folder) {
      mergedMeta.folder = folder
    } else {
      delete mergedMeta.folder
    }
  }
  if (input.tags !== undefined) {
    mergedMeta.tags = normalizeNoteTags(input.tags)
  } else if (!Array.isArray(mergedMeta.tags)) {
    mergedMeta.tags = []
  }

  // 仅当正文改变或显式传入 excerpt 时刷新摘要，否则保留原 excerpt。
  if (input.excerpt !== undefined || input.markdown !== undefined) {
    const excerpt = buildNoteExcerpt(markdown, input.excerpt)
    if (excerpt) {
      mergedMeta.excerpt = excerpt
    } else {
      delete mergedMeta.excerpt
    }
  }

  const mergedBody: Record<string, unknown> = {
    ...baseBody,
    markdown,
  }

  return hubSyncPutItem<SharedNoteMeta>({
    kind: "knowledge",
    id: input.id,
    baseRev: input.baseRev,
    meta: mergedMeta as unknown as SharedNoteMeta,
    body: mergedBody,
  })
}

/** 乐观锁软删除共享笔记（仅从 Hub 移除，不动本地仓库文件）。 */
export async function deleteSharedNote(params: {
  id: string
  baseRev: number
}): Promise<HubSyncWriteResult<SharedNoteMeta>> {
  return hubSyncDeleteItem<SharedNoteMeta>({
    kind: "knowledge",
    id: params.id,
    baseRev: params.baseRev,
  })
}

/** 已打开笔记详情的新鲜度状态（R07：同时覆盖单条 SSE 变更与重连目录追平）。 */
export type SharedNoteFreshness = "fresh" | "stale" | "deleted"

/**
 * 单调版本合入单条笔记头（R06）：
 * - 比较 `(revision, seq)`，旧事件或重复事件绝不覆盖新版本；
 * - 保留软删除墓碑的版本依据，防止迟到的旧更新复活已删除记录。
 */
export function mergeNoteHeaderMonotonic(
  prev: SyncItemHeader<SharedNoteMeta>[],
  incoming: SyncItemHeader<SharedNoteMeta>
): SyncItemHeader<SharedNoteMeta>[] {
  const existing = prev.find((item) => item.id === incoming.id)
  if (
    existing &&
    (incoming.revision < existing.revision ||
      (incoming.revision === existing.revision && incoming.seq <= existing.seq))
  ) {
    return prev
  }
  const rest = prev.filter((item) => item.id !== incoming.id)
  return [...rest, incoming]
}

/**
 * 判定当前已打开笔记详情相对于最新目录是否已过期或已删除（R07）。
 */
export function evaluateNoteDetailFreshness(
  selected: Pick<SharedNoteDetail, "summary"> | null,
  headers: SyncItemHeader<SharedNoteMeta>[],
  staleNoteIds: Record<string, number>
): SharedNoteFreshness {
  if (!selected) return "fresh"
  const { id, revision } = selected.summary
  const matched = headers.find((item) => item.id === id)
  if (!matched || matched.deleted) {
    return "deleted"
  }
  if (matched.revision > revision) {
    return "stale"
  }
  const pushedRev = staleNoteIds[id]
  if (pushedRev !== undefined && pushedRev > revision) {
    return "stale"
  }
  return "fresh"
}

/**
 * React Hook：组网知识目录、本地筛选与实时增量同步。
 *
 * - 只消费 `hubSyncList("knowledge")`（0 正文下载）；
 * - 远端变更到达时自动更新目录并记录 `staleNoteIds[id] = revision` 供当前打开笔记按需刷新。
 */
export function useSharedKnowledge(filter?: SharedKnowledgeFilter | null) {
  const [status, setStatus] = useState<HubSyncStatus | null>(null)
  const [headers, setHeaders] = useState<SyncItemHeader<SharedNoteMeta>[]>([])
  const [staleNoteIds, setStaleNoteIds] = useState<Record<string, number>>({})
  const [matches, setMatches] = useState<SyncItemHeader<SharedNoteMeta>[]>([])
  const sessionKeyRef = useRef<string | null>(null)
  const fetchSeqRef = useRef(0)

  useEffect(() => {
    let active = true
    let offs: Array<() => void> = []

    const fetchLatest = async () => {
      const reqSeq = ++fetchSeqRef.current
      try {
        const [nextStatus, nextHeaders] = await Promise.all([
          hubSyncStatus(),
          hubSyncList<SharedNoteMeta>("knowledge"),
        ])
        if (!active || reqSeq !== fetchSeqRef.current) return
        const nextKey = getHubSessionKey(nextStatus)
        const sameSession = sessionKeyRef.current === nextKey
        sessionKeyRef.current = nextKey
        setStatus(nextStatus)
        if (!sameSession) {
          setMatches([])
          setStaleNoteIds({})
        }
        // 本地目录不返回已删除项。重连后丢弃快照游标之前的旧头，只合并更晚到达的推送。
        setHeaders((prev) =>
          mergeCatalogSnapshotMonotonic(
            prev.filter(
              (item) => item.deleted || item.seq > nextStatus.lastSeq
            ),
            nextHeaders,
            sameSession
          )
        )
      } catch {
        // 单机或未配置 Hub 时保持空列表，不影响本地知识库。
      }
    }

    void (async () => {
      try {
        // O03：先建立订阅，再拉取快照并单调合并，消灭组件挂载空窗漏更新。
        const unsubs = await Promise.all([
          subscribeHubSyncChanges<SharedNoteMeta>((header) => {
            if (!active || header.kind !== "knowledge") return
            setHeaders((prev) => mergeNoteHeaderMonotonic(prev, header))
            setStaleNoteIds((prev) => ({
              ...prev,
              [header.id]: Math.max(prev[header.id] ?? 0, header.revision),
            }))
          }),
          subscribeHubSyncCatalogSynced(() => {
            if (!active) return
            void fetchLatest()
          }),
          subscribeHubSyncStatus((next) => {
            if (!active) return
            const nextKey = getHubSessionKey(next)
            const changed =
              sessionKeyRef.current !== null &&
              sessionKeyRef.current !== nextKey
            sessionKeyRef.current = nextKey
            setStatus(next)
            if (changed) {
              setHeaders([])
              setMatches([])
              setStaleNoteIds({})
              void fetchLatest()
            }
          }),
        ])
        if (active) {
          offs = unsubs
        } else {
          for (const off of unsubs) off()
        }
      } catch {
        // 非桌面测试环境忽略订阅异常。
      }
      if (active) {
        await fetchLatest()
      }
    })()

    return () => {
      active = false
      for (const off of offs) off()
    }
  }, [])

  // 全文筛选只向本机请求命中条目的头，不把整库正文传进 WebView。
  const query = filter?.query?.trim()
  useEffect(() => {
    if (!query || !hasTextLibrary(status)) return
    let active = true
    const timer = setTimeout(() => {
      void hubSyncList<SharedNoteMeta>("knowledge", query)
        .then((items) => {
          if (active) setMatches(items)
        })
        .catch(() => {
          if (active) setMatches([])
        })
    }, 60)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [query, headers, status])

  const notes = useMemo(() => {
    if (!hasTextLibrary(status)) return []
    if (!query) return filterSharedNoteSummaries(headers, filter)
    const ids = new Set(matches.map((item) => item.id))
    return filterSharedNoteSummaries(
      headers.filter((item) => ids.has(item.id)),
      { folder: filter?.folder, tag: filter?.tag }
    )
  }, [headers, filter, query, matches, status])

  const acknowledgeNoteRefresh = useCallback((id: string) => {
    setStaleNoteIds((prev) => {
      if (!(id in prev)) return prev
      const next = { ...prev }
      delete next[id]
      return next
    })
  }, [])

  const createNote = useCallback(async (input: CreateSharedNoteInput) => {
    const res = await createSharedNote(input)
    if (res.status === "applied") {
      setHeaders((prev) => mergeNoteHeaderMonotonic(prev, res.header))
    }
    return res
  }, [])

  const updateNote = useCallback(async (input: UpdateSharedNoteInput) => {
    const res = await updateSharedNote(input)
    if (res.status === "applied") {
      setHeaders((prev) => mergeNoteHeaderMonotonic(prev, res.header))
    }
    return res
  }, [])

  const deleteNote = useCallback(
    async (params: { id: string; baseRev: number }) => {
      const res = await deleteSharedNote(params)
      if (res.status === "applied") {
        setHeaders((prev) => mergeNoteHeaderMonotonic(prev, res.header))
      }
      return res
    },
    []
  )

  const refresh = useCallback(async () => {
    const nextStatus = await hubSyncRefresh()
    const nextHeaders = await hubSyncList<SharedNoteMeta>("knowledge")
    setStatus(nextStatus)
    setHeaders(nextHeaders)
    return nextStatus
  }, [])

  return {
    status,
    canWrite: canWriteTextLibrary(status),
    headers,
    notes,
    staleNoteIds,
    acknowledgeNoteRefresh,
    loadNote: loadSharedNote,
    createNote,
    updateNote,
    deleteNote,
    refresh,
  }
}
