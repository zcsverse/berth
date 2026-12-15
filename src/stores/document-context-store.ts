import { create } from "zustand"

/**
 * 阅读区当前文档的唯一登记处：查看器在这里登记，`WorkspaceCurrentSelection`
 * 订阅 `current` 并上报宿主的工作区快照，本模块自身不调用后端。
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

interface RegisteredDocumentContext {
  document: DocumentContextDocument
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

function sameDocumentState(
  left: DocumentContextDocument,
  right: DocumentContextDocument
): boolean {
  return (
    left.id === right.id &&
    left.kind === right.kind &&
    left.title === right.title &&
    left.path === right.path &&
    left.url === right.url &&
    left.mime === right.mime &&
    left.content === right.content &&
    left.revision === right.revision &&
    left.displayPath === right.displayPath
  )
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

/** Latest registered document snapshot — not reactive by design. */
let documentRef: DocumentContextDocument | null = null

// ---------------------------------------------------------------------------
// Commit
// ---------------------------------------------------------------------------

function commit(next: RegisteredDocumentContext | null): void {
  const previous = useDocumentContextStore.getState().current
  if (previous === next) return
  if (
    previous &&
    next &&
    sameDocument(previous.document, next.document) &&
    sameDocumentState(previous.document, next.document)
  ) {
    return
  }
  useDocumentContextStore.setState({ current: next })
}

// ---------------------------------------------------------------------------
// Reactive slice
// ---------------------------------------------------------------------------

interface DocumentContextState {
  /** Latest committed context; consumed by WorkspaceCurrentSelection. */
  current: RegisteredDocumentContext | null
}

export const useDocumentContextStore = create<DocumentContextState>()(() => ({
  current: null,
}))

// ---------------------------------------------------------------------------
// Public API (module functions — reference-stable, no React needed)
// ---------------------------------------------------------------------------

/**
 * Register (or merge into) the current right-side document. Renderers call
 * this on load and on metadata/snapshot updates.
 */
export function registerDocument(document: DocumentContextDocument): void {
  if (!document.kind.trim()) return
  documentRef = mergeDocument(documentRef, document)
  commit({ document: documentRef })
}

/** Clear the current document (optionally scoped to one document id). */
export function clearDocument(documentId?: string): void {
  if (documentId && documentRef && documentKey(documentRef) !== documentId) {
    return
  }
  documentRef = null
  commit(null)
}

// ---------------------------------------------------------------------------
// Test support
// ---------------------------------------------------------------------------

/** Reset state. Used by tests. */
export function resetDocumentContextStore(): void {
  documentRef = null
  useDocumentContextStore.setState({ current: null })
}
