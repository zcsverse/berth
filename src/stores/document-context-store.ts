/**
 * 查看器登记自己掌握、磁盘上没有的正文（会话记录、任务等）。终端 Agent 来读时由
 * `lib/files/reading-area.ts` 按 id 取用；本模块不调用后端。
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * The only document description a renderer needs to provide.  File type
 * details stay inside the renderer/provider; the rest of the workbench only
 * deals with this source-neutral shape.
 */
export interface DocumentContextDocument {
  /** Stable identity within the right-side workspace. */
  id?: string
  kind: string
  title?: string | null
  path?: string | null
  url?: string | null
  mime?: string | null
  /** Unsaved/editor/live-view text, when the renderer already has it. */
  content?: string | null
  revision?: string | null
  /** 用于展示的路径。 */
  displayPath?: string | null
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function documentKey(document: DocumentContextDocument): string {
  const explicit = document.id?.trim()
  if (explicit) return explicit
  return [document.kind, document.path ?? "", document.url ?? ""].join("|")
}

function sameDocument(
  left: DocumentContextDocument,
  right: DocumentContextDocument
): boolean {
  return documentKey(left) === documentKey(right)
}

function sameDocumentSource(
  left: DocumentContextDocument,
  right: DocumentContextDocument
): boolean {
  return (
    (right.id === undefined || left.id === right.id) &&
    left.kind === right.kind &&
    (right.path === undefined || left.path === right.path) &&
    (right.url === undefined || left.url === right.url) &&
    (right.mime === undefined || left.mime === right.mime)
  )
}

function mergeDocument(
  current: DocumentContextDocument | null,
  next: DocumentContextDocument
): DocumentContextDocument {
  if (!current || !sameDocument(current, next)) {
    return next
  }

  const sourceChanged = !sameDocumentSource(current, next)
  const revisionChanged =
    next.revision !== undefined &&
    current.revision !== undefined &&
    next.revision !== current.revision

  // Loading events often carry only metadata. Keep the most recent bounded
  // snapshot until a different source or revision explicitly replaces it;
  // this prevents a later metadata event with `content: null` from erasing
  // the current body, while preventing a new page from inheriting the
  // previous page's snapshot.
  const canPreserveSnapshot = !sourceChanged && !revisionChanged
  const content =
    canPreserveSnapshot && next.content == null
      ? (current.content ?? null)
      : next.content

  return {
    ...current,
    ...next,
    id: next.id === undefined ? current.id : next.id,
    title: next.title === undefined ? current.title : next.title,
    path: next.path === undefined ? current.path : next.path,
    url: next.url === undefined ? current.url : next.url,
    mime: next.mime === undefined ? current.mime : next.mime,
    content,
    revision: next.revision === undefined ? current.revision : next.revision,
    displayPath:
      next.displayPath === undefined ? current.displayPath : next.displayPath,
  }
}

/** 只为还开着的标签服务，留最近用过的这些就够。 */
const MAX_DOCUMENTS = 32
const documents = new Map<string, DocumentContextDocument>()

/** 登记或合并一份文档；查看器在载入、元数据或正文更新时调用。 */
export function registerDocument(document: DocumentContextDocument): void {
  if (!document.kind.trim()) return
  const key = documentKey(document)
  const merged = mergeDocument(documents.get(key) ?? null, document)
  documents.delete(key)
  documents.set(key, merged)
  if (documents.size > MAX_DOCUMENTS)
    documents.delete(documents.keys().next().value!)
}

export function registeredDocument(id: string): DocumentContextDocument | null {
  return documents.get(id) ?? null
}

/** 供测试清空。 */
export function resetDocumentContextStore(): void {
  documents.clear()
}
