// 同一浏览器标签页内的轻量现场恢复（sessionStorage）。
// 仅用于远程移动端切后台被重载时保住阅读位置与未落盘草稿；关闭标签页即自动释放。

const SCROLL_PREFIX = "berth:editor-scroll:v1:"
const DRAFT_PREFIX = "berth:file-draft:v1:"

/** 单条草稿上限（512KB），避免超大文本撑爆 sessionStorage 配额。 */
const MAX_DRAFT_CHARS = 512 * 1024
/** 草稿最长保留 30 分钟，过期后不再自动恢复。 */
const DRAFT_TTL_MS = 30 * 60 * 1000

interface StoredFileDraft {
  content: string
  etag: string | null
  /** 写草稿时还在路上的那次保存的内容：页面卸载时它可能已落盘，磁盘等于它也算草稿的底。 */
  landing?: string
  savedAt: number
}

/** 已发出、还没回音的保存（按路径）；只在本页内存里，写草稿时带上。 */
const landingSaves = new Map<string, string>()

export function markFileSaving(path: string, content: string | null): void {
  if (content === null) landingSaves.delete(path)
  else landingSaves.set(path, content)
}

function getStorage(): Storage | null {
  try {
    return typeof window !== "undefined" ? window.sessionStorage : null
  } catch {
    return null
  }
}

export function loadEditorScrollTop(documentId: string): number {
  const storage = getStorage()
  if (!storage || !documentId) return 0
  try {
    const raw = storage.getItem(`${SCROLL_PREFIX}${documentId}`)
    if (!raw) return 0
    const parsed = Number(raw)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
  } catch {
    return 0
  }
}

export function saveEditorScrollTop(
  documentId: string,
  scrollTop: number
): void {
  const storage = getStorage()
  if (!storage || !documentId) return
  const key = `${SCROLL_PREFIX}${documentId}`
  try {
    if (!Number.isFinite(scrollTop) || scrollTop <= 0) {
      storage.removeItem(key)
      return
    }
    storage.setItem(key, String(Math.round(scrollTop)))
  } catch {
    // 隐私模式或配额已满时静默忽略，不影响编辑。
  }
}

export function savePendingFileDraft(
  path: string,
  draft: { content: string; etag: string | null }
): void {
  const storage = getStorage()
  if (!storage || !path) return
  if (draft.content.length > MAX_DRAFT_CHARS) return
  const payload: StoredFileDraft = {
    content: draft.content,
    etag: draft.etag,
    landing: landingSaves.get(path),
    savedAt: Date.now(),
  }
  try {
    storage.setItem(`${DRAFT_PREFIX}${path}`, JSON.stringify(payload))
  } catch {
    // 配额不足时静默降级，已有常规自动保存兜底。
  }
}

export function clearPendingFileDraft(path: string): void {
  const storage = getStorage()
  if (!storage || !path) return
  try {
    storage.removeItem(`${DRAFT_PREFIX}${path}`)
  } catch {
    // ignore
  }
}

/**
 * 仅在磁盘还是草稿的底时恢复（etag 与草稿记录的一致，或等于写草稿时在路上的那次保存），且未过期；
 * 绝不静默覆盖桌面端或外部进程刚写入的新版本。
 */
export function consumeMatchingFileDraft(
  path: string,
  currentEtag: string | null,
  currentContent: string
): string | null {
  const storage = getStorage()
  if (!storage || !path) return null
  const key = `${DRAFT_PREFIX}${path}`
  try {
    const raw = storage.getItem(key)
    if (!raw) return null
    storage.removeItem(key)
    const parsed = JSON.parse(raw) as Partial<StoredFileDraft>
    if (
      typeof parsed.content !== "string" ||
      typeof parsed.savedAt !== "number"
    ) {
      return null
    }
    if (Date.now() - parsed.savedAt > DRAFT_TTL_MS) return null
    const onBase =
      (parsed.etag ?? null) === (currentEtag ?? null) ||
      (typeof parsed.landing === "string" && parsed.landing === currentContent)
    return onBase ? parsed.content : null
  } catch {
    try {
      storage.removeItem(key)
    } catch {
      // ignore
    }
    return null
  }
}
