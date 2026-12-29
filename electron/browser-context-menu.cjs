"use strict"

const LABELS = {
  zh: {
    undo: "撤销",
    redo: "重做",
    cut: "剪切",
    copy: "复制",
    paste: "粘贴",
    selectAll: "全选",
    openLink: "在新标签打开",
    copyLink: "复制链接",
    copyImage: "复制图片",
    copyImageUrl: "复制图片地址",
    back: "后退",
    forward: "前进",
    reload: "刷新",
    inspect: "检查元素",
  },
  en: {
    undo: "Undo",
    redo: "Redo",
    cut: "Cut",
    copy: "Copy",
    paste: "Paste",
    selectAll: "Select All",
    openLink: "Open in New Tab",
    copyLink: "Copy Link",
    copyImage: "Copy Image",
    copyImageUrl: "Copy Image Address",
    back: "Back",
    forward: "Forward",
    reload: "Reload",
    inspect: "Inspect Element",
  },
}

/**
 * 内置浏览器网页的系统右键菜单模板。
 * 编辑动作直接作用于被右键的 webContents，不用 `role`：`role` 作用于当前焦点，且文案不跟界面语言。
 */
function buildBrowserContextMenu({
  wc,
  params,
  locale,
  canOpenLink,
  openLink,
  navigate,
  writeText,
  selectionActions = [],
  runSelectionAction,
}) {
  const labels = /^zh/i.test(locale || "") ? LABELS.zh : LABELS.en
  const can = (action) => Boolean(params.editFlags?.[`can${action}`])
  const item = (key, click, enabled = true) => ({
    label: labels[key],
    enabled,
    click,
  })

  const groups = []
  if (params.linkURL) {
    groups.push([
      ...(canOpenLink(params.linkURL)
        ? [item("openLink", () => openLink(params.linkURL))]
        : []),
      item("copyLink", () => writeText(params.linkURL)),
    ])
  }
  if (params.mediaType === "image") {
    groups.push([
      item(
        "copyImage",
        () => wc.copyImageAt(params.x, params.y),
        Boolean(params.hasImageContents)
      ),
      ...(params.srcURL
        ? [item("copyImageUrl", () => writeText(params.srcURL))]
        : []),
    ])
  }
  if (params.isEditable) {
    groups.push(
      [
        item("undo", () => wc.undo(), can("Undo")),
        item("redo", () => wc.redo(), can("Redo")),
      ],
      [
        item("cut", () => wc.cut(), can("Cut")),
        item("copy", () => wc.copy(), can("Copy")),
        item("paste", () => wc.paste(), can("Paste")),
        item("selectAll", () => wc.selectAll(), can("SelectAll")),
      ]
    )
  } else if (params.selectionText?.trim()) {
    const text = params.selectionText.trim()
    groups.push([
      item("copy", () => wc.copy(), can("Copy")),
      ...selectionActions.map(({ key, title }) => ({
        label: title,
        click: () => runSelectionAction(key, text),
      })),
    ])
  }
  if (groups.length === 0) {
    const history = wc.navigationHistory
    groups.push([
      item("back", () => navigate("back"), history.canGoBack()),
      item("forward", () => navigate("forward"), history.canGoForward()),
      item("reload", () => wc.reload()),
    ])
  }
  groups.push([
    item("inspect", () => {
      // 与工具栏的开发者工具一致：独立窗口，不挤占网页
      if (!wc.isDevToolsOpened()) wc.openDevTools({ mode: "detach" })
      wc.inspectElement(params.x, params.y)
    }),
  ])
  return groups.flatMap((group, index) =>
    index === 0 ? group : [{ type: "separator" }, ...group]
  )
}

module.exports = { buildBrowserContextMenu }
