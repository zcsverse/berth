"use client"

import { registerDocument } from "@/stores/document-context-store"
import type { DocumentContextDocument } from "@/stores/document-context-store"

export type { DocumentContextDocument } from "@/stores/document-context-store"

export interface DocumentContextActions {
  registerDocument: (document: DocumentContextDocument) => void
}

const documentContextActions: DocumentContextActions = { registerDocument }

/** 渲染器的稳定动作接口。 */
export function useDocumentContext(): DocumentContextActions {
  return documentContextActions
}
