// 收藏本脚本入口：供划词面板「收藏」按钮及侧栏学习页面调用。

import {
  loadNotebook,
  removeEntry,
  toggleMastered,
  updateEntry,
  upsertEntry,
} from "./notebook-store.js"

export default async function notebook(input) {
  const action = String(input?.action || "list")
  switch (action) {
    case "list": {
      const items = await loadNotebook()
      return { items }
    }
    case "save": {
      return await upsertEntry({
        text: input?.text,
        translation: input?.translation,
        note: input?.note,
        kind: input?.kind,
        lang: input?.lang,
        preserveOrder: input?.preserveOrder === true,
      })
    }
    case "update": {
      return await updateEntry(input?.id, {
        text: input?.text,
        translation: input?.translation,
        note: input?.note,
        kind: input?.kind,
        lang: input?.lang,
        mastered: input?.mastered,
      })
    }
    case "toggleMastered": {
      return await toggleMastered(input?.id)
    }
    case "remove": {
      return await removeEntry(input?.id)
    }
    default:
      throw new Error(`Unknown notebook action: ${action}`)
  }
}
