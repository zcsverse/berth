"use strict"

/**
 * 在网页里读内容、按编号找元素的脚本，由 browser-manager.cjs 放进隔离环境执行：
 * 与网页脚本互不可见，也不在页面上留记号。同一个文档里只装一次，编号因此能留到下一次操作。
 */

const PLAYWRIGHT_SOURCE = require("./page-snapshot-bundle.cjs")

/* global document, window, innerWidth, innerHeight, getComputedStyle, Node, Event */

/** 在网页里运行；`injected` 是 Playwright 的 InjectedScript，只用它的无障碍树。 */
function createPage(injected) {
  const CONTROL = [
    "a[href]",
    "button",
    "input:not([type=hidden])",
    "textarea",
    "select",
    "summary",
    "[contenteditable='']",
    "[contenteditable=true]",
    "[contenteditable=plaintext-only]",
    "[onclick]",
    "[tabindex='0']:not([role])",
    ...[
      "button",
      "link",
      "tab",
      "checkbox",
      "radio",
      "switch",
      "menuitem",
      "menuitemcheckbox",
      "menuitemradio",
      "option",
      "treeitem",
      "combobox",
      "textbox",
      "searchbox",
      "slider",
      "spinbutton",
    ].map((role) => `[role=${role}]`),
  ].join()
  const FIELD = "input,textarea,select"
  const TABLE_ROW = "tr,[role=row]"
  const ROW = `${TABLE_ROW},li,[role=listitem],[role=option],[role=treeitem]`
  // 小于这个尺寸的 SVG 当图标
  const CHART_WIDTH = 160
  const CHART_HEIGHT = 80
  const CUES_TIMEOUT_MS = 1_500

  const squash = (text) => (text ?? "").replace(/\s+/g, " ").trim()

  /** 页面上看到的上一级：跨过 slot 与 Shadow DOM 的边界。 */
  const parentOf = (el) =>
    el.assignedSlot ?? el.parentElement ?? el.getRootNode().host ?? null
  const closest = (el, selector) => {
    while (el && !el.matches(selector)) el = parentOf(el)
    return el
  }
  function* everyElement(root) {
    for (const el of root.querySelectorAll("*")) {
      yield el
      if (el.shadowRoot) yield* everyElement(el.shadowRoot)
    }
  }
  const isVisible = (el) => {
    const { width, height } = el.getBoundingClientRect()
    return (
      width > 0 &&
      height > 0 &&
      el.checkVisibility({ visibilityProperty: true })
    )
  }
  const isEditor = (el) => el.isContentEditable && !el.matches(FIELD)

  // 编号。同一个元素只要还是原来的样子就一直用同一个；不重复使用，旧编号不会指到别的元素。
  let refs = new Map()
  const known = new WeakMap()
  let next = 1

  /** 元素自己的样子。正在输入的内容会变，不算在内。 */
  const labelOf = (el) => {
    if (el.matches("input[type=button],input[type=submit],input[type=reset]"))
      return squash(el.value)
    const label = el.getAttribute("aria-label")
    if (label) return squash(label)
    if (el.matches(FIELD)) return el.name || el.id || el.placeholder || ""
    return isEditor(el) ? "" : squash(el.textContent).slice(0, 200)
  }
  /** 所在的那一行是哪一行：滚动后表格常把同一批元素换成别的行来用。 */
  const rowOf = (el) => {
    const row = parentOf(el) && closest(parentOf(el), ROW)
    if (!row) return ""
    if (row.matches(TABLE_ROW)) {
      for (const cell of row.children)
        if (squash(cell.textContent))
          return squash(cell.textContent).slice(0, 200)
      return ""
    }
    const plain = [...row.childNodes].filter(
      (node) =>
        node.nodeType !== Node.ELEMENT_NODE ||
        !(node.matches(CONTROL) || node.querySelector(CONTROL))
    )
    return squash(plain.map((node) => node.textContent).join(" ")).slice(0, 200)
  }
  const refOf = (el) => {
    const label = labelOf(el)
    const row = rowOf(el)
    let own = known.get(el)
    if (own?.label !== label || own.row !== row) {
      own = { id: `e${next++}`, label, row }
      known.set(el, own)
    }
    refs.set(own.id, el)
    return own.id
  }

  /** 编号失效时宁可报错，不猜。 */
  const find = ({ ref, shown, css }) => {
    if (!ref) {
      const el = document.querySelector(css)
      if (!el) throw new Error("element not found")
      return el
    }
    const el = refs.get(ref)
    if (!el?.isConnected)
      throw new Error(`${shown} is no longer on the page; take a new snapshot`)
    const was = known.get(el)
    const label = labelOf(el)
    if (was.label !== label || was.row !== rowOf(el))
      throw new Error(
        `${shown} now shows something else (was ${JSON.stringify(was.label || was.row)}); take a new snapshot`
      )
    return el
  }

  const hitAt = (x, y) => {
    let hit = document.elementFromPoint(x, y)
    while (hit?.shadowRoot) {
      const inner = hit.shadowRoot.elementFromPoint(x, y)
      if (!inner || inner === hit) break
      hit = inner
    }
    return hit
  }

  /**
   * 被铺满窗口的浮层挡住的部分。按分支判断：浮层以外的分支只要还有一处点得到就整支保留。
   * 没有这样的浮层返回 null。
   */
  const coveredBy = () => {
    let cover = null
    for (const [x, y] of [
      [2, 2],
      [innerWidth - 3, 2],
      [2, innerHeight - 3],
      [innerWidth - 3, innerHeight - 3],
    ]) {
      let el = hitAt(x, y)
      for (; el; el = parentOf(el)) {
        if (el.matches(":modal")) break
        const { position } = getComputedStyle(el)
        if (position !== "fixed" && position !== "absolute") continue
        const { left, top, right, bottom } = el.getBoundingClientRect()
        if (
          left <= 1 &&
          top <= 1 &&
          right >= innerWidth - 1 &&
          bottom >= innerHeight - 1
        )
          break
      }
      if (!el || (cover && cover !== el)) return null
      cover = el
    }
    if (!cover) return null
    const above = new Set()
    for (let el = cover; el; el = parentOf(el)) above.add(el)
    /** `el` 所在的、与浮层并列的分支；在浮层里或包着浮层的没有。 */
    const branchOf = (el) => {
      let branch = null
      for (; el && el !== cover; el = parentOf(el)) {
        if (above.has(el)) return branch
        branch = el
      }
      return null
    }
    const reachable = new Map()
    const steps = 12
    for (let i = 0; i < steps * steps; i++) {
      const hit = hitAt(
        ((i % steps) + 0.5) * (innerWidth / steps),
        (Math.floor(i / steps) + 0.5) * (innerHeight / steps)
      )
      const branch = hit && branchOf(hit)
      if (branch) reachable.set(branch, true)
    }
    const isHit = (el) => {
      const { left, top, width, height } = el.getBoundingClientRect()
      const hit = hitAt(left + width / 2, top + height / 2)
      return Boolean(hit) && (el === hit || el.contains(hit))
    }
    return (el) => {
      const branch = branchOf(el)
      if (!branch) return false
      if (!reachable.has(branch))
        reachable.set(
          branch,
          [branch, ...branch.querySelectorAll(CONTROL)].some(isHit)
        )
      return !reachable.get(branch)
    }
  }

  /** 图形、视频等文字说不清的内容。 */
  const pictureKind = (el) => {
    if (/^(CANVAS|VIDEO|AUDIO|EMBED|OBJECT)$/.test(el.tagName))
      return el.tagName.toLowerCase()
    if (el.tagName.toLowerCase() !== "svg") return ""
    const { width, height } = el.getBoundingClientRect()
    return width >= CHART_WIDTH && height >= CHART_HEIGHT ? "chart" : ""
  }

  const isOperable = (el) => {
    if (el.matches(CONTROL)) return true
    if (
      getComputedStyle(el).cursor !== "pointer" ||
      el.matches("html,body,label")
    )
      return false
    const parent = parentOf(el)
    return !parent || getComputedStyle(parent).cursor !== "pointer"
  }

  const isSecret = (el) =>
    el.type === "password" || /\bcc-(number|csc)\b/.test(el.autocomplete ?? "")

  /** 无障碍树里没有的：当前值、选项、网址、收起与只读。 */
  const describe = (el, node) => {
    const has = (name) => el.getAttribute(name)?.toLowerCase()
    if (el.matches(FIELD)) {
      node.field = {
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute("type") || "",
        name: el.getAttribute("name") || "",
        ariaLabel: el.getAttribute("aria-label") || "",
      }
      node.children = []
      if (el.placeholder) node.placeholder = el.placeholder
      if (el.readOnly) node.readonly = true
      if (el.tagName === "SELECT") {
        const label = (option) => squash(option.text)
        node.value = [...el.selectedOptions].map(label).join(", ")
        node.options = [...el.options].map(label)
      } else if (el.type === "file") {
        node.role = "file input"
        node.value = [...el.files].map((file) => file.name).join(", ")
      } else if (el.type === "checkbox" || el.type === "radio")
        node.checked = el.indeterminate ? "mixed" : el.checked
      else if (!/^(button|submit|reset|image)$/.test(el.type))
        node.value = isSecret(el) && el.value ? "(hidden)" : el.value
    } else if (isEditor(el)) {
      node.value = el.innerText.trim()
      node.children = []
    } else if (
      /^(checkbox|radio|switch|menuitemcheckbox|menuitemradio)$/.test(node.role)
    )
      node.checked =
        has("aria-checked") === "mixed"
          ? "mixed"
          : has("aria-checked") === "true"
    else if (/^(progressbar|meter|slider|spinbutton)$/.test(node.role)) {
      const value =
        el.getAttribute("aria-valuetext") ?? el.getAttribute("aria-valuenow")
      if (value) node.value = value
      if (/^(PROGRESS|METER)$/.test(el.tagName)) {
        // 里面的内容只给不认识这个标签的浏览器看
        node.children = []
        if (el.tagName === "METER") node.value ??= String(el.value)
        else if (el.position >= 0)
          node.value ??= `${Math.round(el.position * 100)}%`
      }
    }
    if (el.matches(":disabled") || has("aria-disabled") === "true")
      node.disabled = true
    if (el.tagName === "SUMMARY")
      node.expanded = Boolean(el.parentElement?.open)
    else if (has("aria-expanded"))
      node.expanded = has("aria-expanded") === "true"
    if (el.tagName === "A" && el.href) node.url = String(el.href)
    if (/^I?FRAME$/.test(el.tagName)) node.url = el.src || ""
    if (el.ownerDocument.activeElement === el && el !== document.body)
      node.focused = true
  }

  /** 前面紧挨着的是不是 `<br>`；隔着行内元素也算。 */
  const followsBreak = (node) => {
    while (node && !node.previousSibling) node = node.parentNode
    return node?.previousSibling.nodeName === "BR"
  }
  /**
   * Playwright 会丢掉 `<br>`，前后两行的字就粘在一起。取文字时给换行后的那段补一个空格；
   * 这里的原型只属于隔离环境，网页看不到，取完即还原。
   */
  const takeSnapshot = () => {
    const own = Object.getOwnPropertyDescriptor(Node.prototype, "nodeValue")
    Object.defineProperty(Node.prototype, "nodeValue", {
      ...own,
      get() {
        const value = own.get.call(this)
        return value && this.nodeType === Node.TEXT_NODE && followsBreak(this)
          ? ` ${value}`
          : value
      },
    })
    try {
      injected.ariaSnapshotJSON(document.body, { mode: "ai" })
    } finally {
      Object.defineProperty(Node.prototype, "nodeValue", own)
    }
  }

  /** Playwright 的无障碍树 → 精简后的节点；`elements` 记下每个元素的节点。 */
  const buildTree = (covered) => {
    takeSnapshot()
    const { root } = injected._lastAriaSnapshotForQuery
    const [elementKey] = Object.getOwnPropertySymbols(root)
    const elements = new Map()
    const sources = new WeakMap()
    let operable = 0
    let hidden = 0

    const add = (el, node) => {
      elements.set(el, node)
      sources.set(node, el)
      const kind = pictureKind(el)
      if (kind) node.role = kind
      describe(el, node)
      const canOperate = isOperable(el)
      if (canOperate) operable += 1
      if (canOperate || kind || node.role === "iframe") node.ref = refOf(el)
      if (canOperate && node.role === "generic")
        node.role = isEditor(el) ? "textbox" : "clickable"
      return node
    }
    const convert = (aria) => {
      if (typeof aria === "string") return aria
      const el = aria[elementKey]
      if (covered?.(el)) {
        hidden += 1
        return null
      }
      const node = { role: aria.role, name: aria.name }
      if (aria.box.inline) node.inline = true
      for (const key of ["level", "pressed", "selected", "invalid"])
        if (aria[key]) node[key] = aria[key]
      node.children = aria.children.map(convert).filter(Boolean)
      return add(el, node)
    }
    const top = {
      role: "generic",
      name: "",
      children: root.children.map(convert).filter(Boolean),
    }

    // 补上无障碍树合并掉的：行内的可点文字、画布、视频，以及藏起来等着用的上传框
    for (const el of everyElement(document)) {
      if (elements.has(el) || el.matches("html,head,head *,body")) continue
      const upload = el.matches("input[type=file]") && el.parentElement
      if (!isVisible(upload && !isVisible(el) ? upload : el)) continue
      const kind = pictureKind(el)
      if (!kind && !isOperable(el)) continue
      if (covered?.(el)) continue
      let parent = parentOf(el)
      while (parent && !elements.has(parent)) parent = parentOf(parent)
      const siblings = (elements.get(parent) ?? top).children
      const label = squash(
        el.getAttribute("aria-label") || el.title || el.textContent
      )
      const node = add(el, {
        role: injected.utils?.getAriaRole?.(el) || "generic",
        name: kind || el.matches(FIELD) ? squash(el.title) : label,
        inline: true,
        children: [],
      })
      // 文字已经并进上一级时，从那里切出来
      const text = squash(el.textContent)
      const at = siblings.findIndex(
        (item) => typeof item === "string" && text && item.includes(text)
      )
      if (at >= 0) {
        const cut = siblings[at].indexOf(text)
        const around = [
          siblings[at].slice(0, cut).trim(),
          node,
          siblings[at].slice(cut + text.length).trim(),
        ]
        siblings.splice(at, 1, ...around.filter(Boolean))
        continue
      }
      const after = siblings.findIndex(
        (item) =>
          typeof item !== "string" &&
          sources.get(item).compareDocumentPosition(el) &
            Node.DOCUMENT_POSITION_PRECEDING
      )
      siblings.splice(after < 0 ? siblings.length : after, 0, node)
    }
    return { tree: top.children, operable, hidden }
  }

  /** 字幕要先让浏览器加载才读得到；只改成「加载但不显示」，读完改回去。 */
  const readCues = async (track) => {
    const { mode } = track
    if (mode === "disabled") track.mode = "hidden"
    try {
      const deadline = Date.now() + CUES_TIMEOUT_MS
      while (!track.cues?.length && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 30))
      return [...(track.cues ?? [])].map((cue) => [
        cue.startTime,
        squash((cue.getCueAsHTML?.() ?? {}).textContent ?? cue.text),
      ])
    } finally {
      if (track.mode !== mode) track.mode = mode
    }
  }
  const readMedia = (prefix, covered) =>
    Promise.all(
      [...everyElement(document)]
        .filter(
          (el) =>
            /^(VIDEO|AUDIO)$/.test(el.tagName) &&
            (el.currentSrc || el.srcObject) &&
            !covered?.(el)
        )
        .map(async (el) => {
          const tracks = [...el.textTracks].filter((track) =>
            /^(subtitles|captions)$/.test(track.kind)
          )
          const track =
            tracks.find((item) => item.mode === "showing") ??
            tracks.find((item) =>
              el.querySelector("track[default]")
                ? item === el.querySelector("track[default]").track
                : false
            ) ??
            tracks[0]
          const name = (item) => item.label || item.language || item.kind
          return {
            kind: el.tagName.toLowerCase(),
            ref: known.has(el) ? prefix + known.get(el).id : undefined,
            title: squash(
              el.getAttribute("aria-label") ||
                el.title ||
                el.closest("figure")?.querySelector("figcaption")?.textContent
            ),
            // 直播是 Infinity，还没加载是 NaN，都不能进 JSON
            duration: Number.isFinite(el.duration) ? el.duration : null,
            live: el.duration === Infinity,
            position: el.currentTime,
            paused: el.paused,
            subtitles: track
              ? { name: name(track), cues: await readCues(track) }
              : null,
            otherSubtitles: tracks.filter((item) => item !== track).map(name),
          }
        })
    )

  /** 页面此刻的结构、音视频与选中的文字。`from` 之前的编号在这个标签里用过了。 */
  const read = async ({ from = 1, prefix = "", media = false }) => {
    const page = {
      url: location.href,
      title: document.title || "",
      contentType: document.contentType,
      loading: document.readyState === "loading",
    }
    if (!document.body || page.contentType === "application/pdf") return page
    next = Math.max(next, from)
    refs = new Map()
    let covered = coveredBy()
    let built = buildTree(covered)
    // 浮层里没有能操作的（比如只是转圈）：下面的内容照样列出
    if (covered && !built.operable) {
      covered = null
      built = buildTree(null)
    }
    if (prefix) {
      const mark = (node) => {
        if (node.ref) node.ref = prefix + node.ref
        node.children?.forEach(mark)
      }
      built.tree.forEach(mark)
    }
    return {
      ...page,
      tree: built.tree,
      hidden: built.hidden,
      selection: window.getSelection()?.toString().trim() ?? "",
      next,
      media: media ? await readMedia(prefix, covered) : [],
    }
  }

  const click = (target) => {
    const el = find(target)
    if (el.disabled || el.getAttribute("aria-disabled") === "true")
      throw new Error("element is disabled")
    el.scrollIntoView({ block: "center" })
    // 点完这一行可能就没了
    const row = rowOf(el)
    el.click()
    return {
      ok: true,
      row,
      tag: el.tagName,
      text: (el.innerText || el.getAttribute("aria-label") || "")
        .trim()
        .slice(0, 120),
    }
  }

  /**
   * 填值走原型链上的 value setter：React 在元素实例上挂了记录旧值的 setter，
   * 直接 el.value = x 会让它以为值没变，input 事件被吞、提交时仍是旧值。
   * 最后 blur 一次，让依赖失焦校验 / 同步隐藏域的表单库（EasyUI、Layui）跟上。
   */
  const fill = (target, wanted) => {
    const el = find(target)
    if (el.disabled) throw new Error("element is disabled")
    let text = String(wanted ?? "")
    if (el.tagName === "SELECT") {
      const options = [...el.options]
      const label = (option) => squash(option.text)
      const hit =
        options.find((option) => option.value === text) ||
        options.find((option) => label(option) === text.trim())
      if (!hit)
        throw new Error(
          `no such option; choose one of: ${options.slice(0, 50).map(label).join(" | ")}`
        )
      if (hit.disabled) throw new Error("option is disabled")
      text = hit.value
    }
    if (!el.isContentEditable && !("value" in el))
      throw new Error("element cannot be filled; choose the input itself")
    el.scrollIntoView({ block: "center" })
    el.focus()
    if (el.isContentEditable) {
      el.textContent = text
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }))
    } else {
      let proto = Object.getPrototypeOf(el)
      let desc
      while (proto && !(desc = Object.getOwnPropertyDescriptor(proto, "value")))
        proto = Object.getPrototypeOf(proto)
      if (desc?.set) desc.set.call(el, text)
      else el.value = text
      el.dispatchEvent(new Event("input", { bubbles: true, composed: true }))
      el.dispatchEvent(new Event("change", { bubbles: true }))
    }
    el.blur()
    return { ok: true }
  }

  const focus = (target) => {
    if (!target) {
      if (/^I?FRAME$/.test(document.activeElement?.tagName ?? ""))
        throw new Error("the focus is inside an iframe; pass selector")
      return { ok: true }
    }
    const el = find(target)
    el.scrollIntoView({ block: "center" })
    el.focus()
    if (!el.matches(":focus, :focus-within"))
      throw new Error("element cannot be focused")
    return { ok: true }
  }

  /**
   * 滚动：给了 deltaY 就滚那么多像素，只给元素则滚到它；都没给往下翻一屏。
   * 滚的是元素所在的滚动容器；没给元素时滚页面，页面本身滚不动（单页应用的外壳）就滚面积最大的容器。
   */
  const scroll = (target, delta) => {
    const page = document.scrollingElement || document.documentElement
    const scrollable = (el) =>
      el.scrollHeight > el.clientHeight + 1 &&
      (el === page ||
        /auto|scroll|overlay/.test(getComputedStyle(el).overflowY))
    let box = page
    if (target) {
      const el = find(target)
      if (delta === null)
        el.scrollIntoView({ block: "center", behavior: "instant" })
      box = el
      while (box && !scrollable(box)) box = parentOf(box)
      box = box || page
    } else if (!scrollable(page)) {
      let best = 0
      for (const el of everyElement(document.body)) {
        const area = el.clientWidth * el.clientHeight
        if (area > best && scrollable(el)) {
          best = area
          box = el
        }
      }
    }
    if (delta !== null || !target)
      box.scrollBy({
        top: delta ?? Math.round(box.clientHeight * 0.9),
        behavior: "instant",
      })
    const top = Math.round(box.scrollTop)
    const max = Math.max(0, box.scrollHeight - box.clientHeight)
    return { ok: true, top, max, atEnd: top >= max - 1 }
  }

  /** 上传框本身，交给 CDP 放文件。 */
  const uploadTarget = (target, count) => {
    const el = find(target)
    if (el.tagName !== "INPUT" || el.type !== "file")
      throw new Error("element is not a file input")
    if (el.disabled) throw new Error("element is disabled")
    if (count > 1 && !el.multiple)
      throw new Error("input accepts a single file")
    return el
  }

  /** 元素在自己这个 frame 视口里的位置；`reveal` 时先滚到看得见。 */
  const boxOf = (el, reveal) => {
    if (reveal) el.scrollIntoView({ block: "center", behavior: "instant" })
    const { left, top, width, height } = el.getBoundingClientRect()
    return { x: left, y: top, width, height }
  }

  return {
    read,
    click,
    fill,
    focus,
    scroll,
    uploadTarget,
    box: (target) => boxOf(find(target), true),
    // 以下两个由 CDP 对 <iframe> 元素调用
    refOfElement: (el) =>
      refs.has(known.get(el)?.id) ? known.get(el).id : null,
    contentOrigin: (el) => {
      const { x, y } = boxOf(el, false)
      return { x: x + el.clientLeft, y: y + el.clientTop }
    },
  }
}

const INSTALL_SCRIPT = `(() => {
  const module = {}
  ;${PLAYWRIGHT_SOURCE}
  const injected = new (module.exports.InjectedScript())(globalThis, {
    isUnderTest: false,
    sdkLanguage: "javascript",
    testIdAttributeName: "data-testid",
    stableRafCount: 1,
    browserName: "chromium",
    shouldPrependErrorPrefix: false,
    isUtilityWorld: true,
    customEngines: [],
  })
  globalThis.__berthPage = (${createPage})(injected)
})()`

/** 调用网页里的一个方法；还没装时返回 undefined。 */
function pageCall(method, ...args) {
  return `globalThis.__berthPage && __berthPage.${method}(${args.map((arg) => JSON.stringify(arg ?? null)).join(", ")})`
}

/** `@e12` / `ref=e12` 指主文档，`@f2:e5` 指子 frame；其余按 CSS 选择器在主文档查找。 */
function resolveBrowserTarget(selector) {
  const css = String(selector || "").trim()
  const m = /^(?:@|ref=)(?:(f\d+):)?(e\d+)$/.exec(css)
  if (m)
    return {
      frameId: m[1] ?? null,
      target: { ref: m[2], shown: `@${m[1] ? `${m[1]}:` : ""}${m[2]}` },
    }
  return { frameId: null, target: css ? { css } : null }
}

const LEGACY_TEXT_CHARS = 24_000
const LEGACY_LINKS = 60
const LEGACY_INPUTS = 30
const LEGACY_ELEMENTS = 300

/** 早先的返回字段，由结构树派生：旧版 CLI、旧宿主和界面还在用。 */
function legacyFields({ tree = [] }) {
  let text = ""
  const links = []
  const inputs = []
  const elements = []
  const line = (node) => {
    if (typeof node === "string") {
      text += /[\s]$|^$/.test(text) ? node : ` ${node}`
      return
    }
    const block = !node.inline
    if (block && !/[\n\t]$|^$/.test(text)) text += "\n"
    const start = text.length
    if (node.field) line(node.value || "")
    else if (node.name && !node.children.length) line(node.name)
    node.children.forEach(line)
    const label = text.slice(start).replace(/\s+/g, " ").trim()
    if (node.role === "cell" || node.role === "gridcell")
      text = `${text.trimEnd()}\t`
    else if (node.role === "row") text = `${text.trimEnd()}\n`
    else if (block && !text.endsWith("\n")) text += "\n"
    collect(node, node.name || label)
  }
  const collect = (node, label) => {
    const href =
      node.role !== "iframe" && /^http/.test(node.url) ? node.url : ""
    if (href && label) links.push({ text: label.slice(0, 120), href })
    if (node.field)
      inputs.push({ ...node.field, placeholder: node.placeholder ?? "" })
    if (!node.ref || node.role === "iframe") return
    elements.push({
      ref: node.ref,
      role: node.field?.tag ?? node.role,
      ...(label ? { text: label.slice(0, 100) } : {}),
      ...(node.value ? { value: String(node.value).slice(0, 100) } : {}),
      ...(node.placeholder ? { placeholder: node.placeholder } : {}),
      ...(href ? { href } : {}),
      ...(node.disabled ? { disabled: true } : {}),
    })
  }
  tree.forEach(line)
  return {
    text: text
      .replace(/\n{3,}/g, "\n\n")
      .trim()
      .slice(0, LEGACY_TEXT_CHARS),
    links: links.slice(0, LEGACY_LINKS),
    inputs: inputs.slice(0, LEGACY_INPUTS),
    elements: elements.slice(0, LEGACY_ELEMENTS),
  }
}

// 再深的层级没有意义，宿主按层级递归也要有上限
const MAX_DEPTH = 200

/** 结构树 → 按先后排好、带层级的一列：网页能嵌套得比 JSON 解析器允许的更深。 */
function flatTree(tree) {
  const nodes = []
  const add = (depth) => (item) => {
    if (typeof item === "string") return nodes.push({ depth, name: item })
    const { children, field: _field, ...node } = item
    nodes.push({ ...node, depth })
    children.forEach(add(Math.min(depth + 1, MAX_DEPTH)))
  }
  tree.forEach(add(0))
  return nodes
}

module.exports = {
  INSTALL_SCRIPT,
  flatTree,
  pageCall,
  resolveBrowserTarget,
  legacyFields,
}
