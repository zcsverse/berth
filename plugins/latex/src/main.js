// LaTeX 编辑器页面：CodeMirror 编辑 + 编译（private/compile.js）+ 版本历史（private/history.js）。
// 文件读写、脏标记、自动保存都归宿主（EditorContext）；这里只负责编辑、编译、记版本。
import { EditorState } from "@codemirror/state"
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
} from "@codemirror/view"
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands"
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search"
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
} from "@codemirror/autocomplete"
import {
  bracketMatching,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language"
import { MergeView } from "@codemirror/merge"
import {
  latexLanguage,
  latexHighlight,
  latexCompletions,
  bibFilesOf,
  bibKeys,
} from "./latex.js"
import { hash } from "../private/history.js"
import { TEXT, timeOf } from "./text.js"

const HISTORY = "private/history.js"
const COMPILE = "private/compile.js"
const NOTES = "private/notes.js"
const PAPERS = "private/papers.js"
// 停笔这么久记一版
const IDLE_SNAPSHOT_MS = 60_000
// 当前编辑器每隔这么久扫一次论文目录，记下没在编辑器里改的文件（Agent 改的 .sty、换的图）
// ponytail: 定时扫描，没打开 LaTeX 编辑器时的改动要等下次打开才记；要实时再接宿主的目录监听
const SCAN_MS = 30_000
// 外部改写 / 扫描到的改动要停这么久才记一版，Agent 一轮批量修改合成一版
const SETTLE_MS = 60_000
// 交给宿主的防抖
const CHANGE_DEBOUNCE_MS = 300

// 语言在 page.init 之后才有，main() 里 await berth.ready 后再取
let t = TEXT.en
const $ = (id) => document.getElementById(id)
const dirname = (path) =>
  path.includes("/") ? path.replace(/\/[^/]*$/, "") : ""

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(props)) {
    if (key.startsWith("on")) node.addEventListener(key.slice(2), value)
    else if (value != null && value !== false)
      node.setAttribute(key, value === true ? "" : value)
  }
  node.append(...children.filter((child) => child != null))
  return node
}

const baseExtensions = (readOnly) => [
  lineNumbers(),
  highlightActiveLineGutter(),
  drawSelection(),
  EditorView.lineWrapping,
  latexLanguage,
  syntaxHighlighting(latexHighlight),
  bracketMatching(),
  highlightSelectionMatches(),
  EditorState.readOnly.of(readOnly),
  EditorView.editable.of(!readOnly),
]

function setTheme(theme) {
  document.documentElement.dataset.theme = theme
}

async function main() {
  await berth.ready
  t = TEXT[berth.ui.locale.startsWith("zh") ? "zh-CN" : "en"]
  const context = berth.ui.context
  if (context.kind !== "editor") return
  const [theme, content, project] = await Promise.all([
    berth.ui.theme(),
    context.load(),
    berth.env.project().catch(() => null),
  ])
  setTheme(theme)
  berth.ui.onTheme(setTheme)
  // 历史、编译要文件的绝对路径；文件不在已打开的项目里时只能编辑
  const absPath = project
    ? `${project.root.replace(/\/+$/, "")}/${context.path}`
    : null
  const isTex = /\.tex$/i.test(context.path)

  // ───── 编辑器 ─────
  let pendingChange = null
  let idleTimer = null
  let applyingExternal = false

  const flushChange = () => {
    if (pendingChange == null) return
    clearTimeout(pendingChange)
    pendingChange = null
    context.change(view.state.doc.toString())
  }

  let citeCache = { at: 0, keys: [] }
  const loadCiteKeys = async () => {
    if (Date.now() - citeCache.at < 10_000) return citeCache.keys
    const keys = []
    for (const name of bibFilesOf(view.state.doc.toString())) {
      const path = dirname(context.path)
        ? `${dirname(context.path)}/${name}`
        : name
      const text = await berth.files.readText(path).catch(() => "")
      keys.push(...bibKeys(text))
    }
    citeCache = { at: Date.now(), keys: [...new Set(keys)] }
    return citeCache.keys
  }

  const view = new EditorView({
    parent: $("editor"),
    state: EditorState.create({
      doc: content,
      extensions: [
        ...baseExtensions(context.readOnly),
        highlightActiveLine(),
        history(),
        indentOnInput(),
        closeBrackets(),
        autocompletion({ override: [latexCompletions(loadCiteKeys)] }),
        keymap.of([
          ...closeBracketsKeymap,
          ...defaultKeymap,
          ...searchKeymap,
          ...historyKeymap,
          ...completionKeymap,
          indentWithTab,
        ]),
        EditorView.updateListener.of((update) => {
          if (!update.docChanged || applyingExternal) return
          clearTimeout(pendingChange)
          pendingChange = setTimeout(flushChange, CHANGE_DEBOUNCE_MS)
          clearTimeout(idleTimer)
          idleTimer = setTimeout(() => snapshot("edit"), IDLE_SNAPSHOT_MS)
        }),
      ],
    }),
  })
  view.focus()

  const replaceDoc = (next) => {
    applyingExternal = true
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: next },
    })
    applyingExternal = false
  }

  context.onFlush(() => {
    flushChange()
    void snapshot("edit")
  })
  let externalTimer = null
  context.onExternalChange((next) => {
    const current = view.state.doc.toString()
    if (next === current) return
    // 外部（多半是 Agent）改写：先存下改前的；改后的等改动停下来再记，一轮改动合成一版
    void snapshot("edit", current, { unsaved: true })
    replaceDoc(next)
    clearTimeout(externalTimer)
    externalTimer = setTimeout(
      () => void snapshot("external", undefined, { settleMs: SETTLE_MS }),
      SETTLE_MS
    )
  })
  // 握手时宿主可能还没读完文件（交来空内容），真正的内容随后经 externalChange 推来；
  // 上面登记监听前推来的那次只更新了桥里的 content，这里补上
  const latest = await context.load()
  if (latest !== view.state.doc.toString()) replaceDoc(latest)

  // ───── 版本历史（只记用户添加过的论文，脚本按文件查所属论文；列表在侧栏 sidebar.js）─────
  // 最近记过的内容；停笔 / 失焦时内容没变就不再起脚本
  let lastRecorded = null
  // 同一页面的记录排队跑，免得两个 git 进程抢同一个仓库
  let queue = Promise.resolve()

  function snapshot(by, text = view.state.doc.toString(), extra) {
    if (!absPath || context.readOnly) return Promise.resolve()
    clearTimeout(idleTimer)
    const key = hash(text)
    if (by === "edit" && key === lastRecorded) return Promise.resolve()
    lastRecorded = key
    // 本文件以编辑器里的内容为准（宿主停笔 5 秒才写盘），其余文件读磁盘
    queue = queue.then(async () => {
      try {
        const result = await berth.scripts.run(HISTORY, {
          action: "snapshot",
          path: absPath,
          content: text,
          by,
          ...extra,
        })
        warnReverted(result?.reverted ?? [])
        // 没新记版本就不让侧栏重读（扫描每 30 秒一次）
        if (result?.recorded) context.notify()
      } catch (error) {
        console.error("[latex] snapshot failed", error)
      }
    })
    return queue
  }

  // 新记的一版把以前删掉的句子又加回来了（多半是 Agent 改回旧写法）：提醒一次
  const warned = new Set()
  function warnReverted(reverted) {
    for (const item of reverted) {
      if (warned.has(item.text)) continue
      warned.add(item.text)
      const excerpt =
        item.text.length > 40 ? `${item.text.slice(0, 40)}…` : item.text
      void berth.ui.notify(
        t.revertedNotice(excerpt, item.file, item.n, item.label)
      )
    }
  }

  // 只让当前（最近激活的）LaTeX 编辑器扫，多个标签页不重复扫
  setInterval(async () => {
    if (document.hidden || !absPath || context.readOnly) return
    const current = await berth.editor.active().catch(() => null)
    if (current?.path === context.path)
      void snapshot("scan", undefined, { settleMs: SETTLE_MS })
  }, SCAN_MS)

  // ───── 对比 / 回退 ─────
  let merge = null

  // 左边 `id` 那一版；右边给了 `to`（另一版）就是那一版，否则是当前内容
  async function openDiff({ id, n, time, to, toN }) {
    const get = (version) =>
      berth.scripts
        .run(HISTORY, { action: "get", path: absPath, id: version })
        .then((result) => result.content)
    const old = await get(id)
    const next = to ? await get(to) : view.state.doc.toString()
    merge?.destroy()
    $("diff-title").textContent = to
      ? t.diffRange(n, toN)
      : t.diffTitle(n, timeOf(berth.ui.locale, time))
    $("diff-legend").textContent = to ? t.diffLegendRange : t.diffLegend
    // 两个旧版之间对比时不提供回退，免得分不清回到哪一版
    $("diff-restore").hidden = context.readOnly || Boolean(to) || !id
    $("diff-restore").onclick = () => void restore(id, n)
    merge = new MergeView({
      a: { doc: old, extensions: baseExtensions(true) },
      b: { doc: next, extensions: baseExtensions(true) },
      parent: $("merge"),
      collapseUnchanged: { margin: 3, minSize: 6 },
      gutter: true,
    })
    $("diff").hidden = false
    $("editor").hidden = true
  }

  function closeDiff() {
    merge?.destroy()
    merge = null
    $("diff").hidden = true
    $("editor").hidden = false
    view.focus()
  }

  // `all`：整篇论文回到那一版（脚本写盘），否则只回本文件
  async function restore(id, n, all = false) {
    if (context.readOnly) return
    await queue
    try {
      const result = await berth.scripts.run(HISTORY, {
        action: "restore",
        path: absPath,
        id,
        all,
        content: view.state.doc.toString(),
      })
      replaceDoc(result.content)
      // 整篇回退时脚本已写盘（那一版没有的文件已删掉），宿主随后推来的外部改写与这里一致
      if (!all) context.change(result.content)
      lastRecorded = hash(result.content)
      closeDiff()
      context.notify()
      void berth.ui.notify(all ? t.restoredAll(n) : t.restored(n))
    } catch (error) {
      void berth.ui.notify(error.message, "error")
    }
  }

  // ───── 编译 ─────
  let compiling = false
  let pdfOpened = false
  let lastPdf = null

  const setStatus = (text, kind = "") => {
    const status = $("status")
    status.textContent = text
    status.dataset.kind = kind
  }

  // 宿主停笔 5 秒才写盘；编译前请宿主立即保存（Ctrl/⌘+S 归宿主），再等磁盘赶上
  async function saveNow(text) {
    flushChange()
    const mac = berth.env.platform === "darwin"
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "s",
        code: "KeyS",
        ctrlKey: !mac,
        metaKey: mac,
      })
    )
    for (let waited = 0; waited <= 8000; waited += 200) {
      const disk = await berth.files.readText(context.path).catch(() => null)
      if (disk === text) return true
      await new Promise((resolve) => setTimeout(resolve, 200))
    }
    return false
  }

  // 错误里的文件相对主文件目录；换成相对 files 根的路径
  const relativeToRoot = (main, file) => {
    const abs = file.startsWith("/") ? file : `${dirname(main)}/${file}`
    const root = project.root.replace(/\/+$/, "")
    return abs.startsWith(`${root}/`) ? abs.slice(root.length + 1) : abs
  }

  function goTo(path, line) {
    if (path !== context.path) {
      void berth.files.open(path)
      return
    }
    const target = view.state.doc.line(
      Math.min(Math.max(line, 1), view.state.doc.lines)
    )
    view.dispatch({
      selection: { anchor: target.from, head: target.to },
      effects: EditorView.scrollIntoView(target.from, { y: "center" }),
    })
    view.focus()
  }

  function renderProblems(result) {
    const panel = $("problems")
    if (result.ok) {
      panel.hidden = true
      return
    }
    const message = result.reason ? t.reasons[result.reason] : null
    const errors = result.errors ?? []
    const text = errors.length
      ? errors
          .map(
            (e) =>
              `${e.file ?? result.main}:${e.line ?? "?"}: ${e.message}${e.source ? `\n  ${e.source}` : ""}`
          )
          .join("\n")
      : result.tail || message || ""
    panel.replaceChildren(
      el(
        "div",
        { class: "problems-head" },
        el("span", {}, message ?? t.errorCount(errors.length)),
        result.reason
          ? null
          : el(
              "button",
              {
                class: "link",
                onclick: () =>
                  void berth.agent
                    .attach({
                      label: t.agentLabel,
                      text: t.agentAsk(context.path, text),
                      path: context.path,
                    })
                    .catch((error) => berth.ui.notify(error.message, "error")),
              },
              t.askAgent
            ),
        el(
          "button",
          { class: "link", onclick: () => (panel.hidden = true) },
          t.close
        )
      ),
      errors.length
        ? el(
            "ul",
            {},
            ...errors.map((e) => {
              const path = e.file ? relativeToRoot(result.main, e.file) : null
              return el(
                "li",
                {},
                el(
                  "button",
                  {
                    class: "problem",
                    disabled: !path || !e.line,
                    onclick: () => goTo(path, e.line),
                  },
                  el(
                    "span",
                    { class: "where" },
                    path ? `${path}:${e.line}` : "—"
                  ),
                  el("span", {}, e.message),
                  e.source ? el("code", {}, e.source) : null
                )
              )
            })
          )
        : result.tail
          ? el("pre", {}, result.tail)
          : null
    )
    panel.hidden = false
  }

  async function compile() {
    if (compiling || !absPath) return
    compiling = true
    $("compile").disabled = true
    setStatus(t.compiling)
    try {
      const text = view.state.doc.toString()
      if (!(await saveNow(text))) {
        setStatus(t.notSaved, "error")
        return
      }
      void snapshot("compile", text)
      const started = Date.now()
      const result = await berth.scripts.run(COMPILE, { path: absPath })
      renderProblems(result)
      lastPdf = result.pdf ?? lastPdf
      $("open-pdf").hidden = !lastPdf
      if (result.ok) {
        setStatus(t.compiled(((Date.now() - started) / 1000).toFixed(1)), "ok")
        // 第一次打开 PDF；之后 PDF 标签随文件变化自己刷新，不再抢焦点
        if (lastPdf && !pdfOpened) {
          pdfOpened = true
          void berth.files.open(lastPdf)
        }
      } else {
        setStatus(result.timedOut ? t.timedOut : t.failed, "error")
      }
    } catch (error) {
      setStatus(t.failed, "error")
      void berth.ui.notify(error.message, "error")
    } finally {
      compiling = false
      $("compile").disabled = false
    }
  }

  // ───── 工具栏 ─────
  $("compile").textContent = t.compile
  $("compile").hidden = !isTex || !absPath || context.readOnly
  $("compile").addEventListener("click", () => void compile())
  $("open-pdf").textContent = t.openPdf
  $("open-pdf").addEventListener(
    "click",
    () => lastPdf && void berth.files.open(lastPdf)
  )
  $("diff-restore").textContent = t.restore
  $("diff-restore").hidden = context.readOnly
  $("diff-close").textContent = t.closeDiff
  $("diff-close").addEventListener("click", closeDiff)
  $("diff-legend").textContent = t.diffLegend

  // ───── 注意点（private/notes.js 写进论文目录的 AGENTS.md）─────
  // 打开输入区时选中的文字作反例
  let noteSample = null

  function openNote() {
    const { from, to } = view.state.selection.main
    const excerpt = view.state.sliceDoc(from, to).trim()
    const line = view.state.doc.lineAt(from).number
    noteSample = excerpt ? { excerpt, line } : null
    $("note-excerpt").textContent = noteSample
      ? t.noteExcerpt(`${context.path}:${line}`, excerpt.replace(/\s+/g, " "))
      : ""
    $("note-excerpt").hidden = !noteSample
    $("note-panel").hidden = false
    $("note-text").focus()
  }

  function closeNote() {
    $("note-panel").hidden = true
    $("note-text").value = ""
    view.focus()
  }

  async function saveNote() {
    const note = $("note-text").value.trim()
    if (!note) return
    $("note-save").disabled = true
    try {
      const { file } = await berth.scripts.run(NOTES, {
        path: absPath,
        note,
        ...noteSample,
      })
      const root = project.root.replace(/\/+$/, "")
      const rel = file.startsWith(`${root}/`)
        ? file.slice(root.length + 1)
        : file
      closeNote()
      void berth.ui.notify(t.noted(rel))
      if ($("note-tell").checked)
        await berth.agent.attach({
          label: t.noteAgentLabel,
          text: t.noteAgentAsk(rel, note),
          path: rel,
        })
    } catch (error) {
      void berth.ui.notify(error.message, "error")
    } finally {
      $("note-save").disabled = false
    }
  }

  $("note").textContent = t.note
  $("note").title = t.noteTitle
  $("note").hidden = !absPath
  $("note").addEventListener("click", openNote)
  $("note-text").placeholder = t.notePlaceholder
  $("note-text").addEventListener("keydown", (event) => {
    if (event.key === "Escape") closeNote()
    else if (event.key === "Enter" && (event.ctrlKey || event.metaKey))
      void saveNote()
  })
  $("note-tell-label").textContent = t.noteTell
  $("note-save").textContent = t.noteSave
  $("note-save").addEventListener("click", () => void saveNote())
  $("note-cancel").textContent = t.noteCancel
  $("note-cancel").addEventListener("click", closeNote)

  // ───── 这段的历史：选中几行，看哪些版本改过它；当前写法在某版被改掉过就提醒 ─────
  function passageEntry(v) {
    const node = document.createElement("li")
    const head = document.createElement("div")
    head.className = "passage-head"
    const by = t.by[v.by]?.(v.from) ?? v.by
    head.append(
      Object.assign(document.createElement("span"), {
        textContent: `#${v.n} · ${timeOf(berth.ui.locale, v.time)} · ${by}`,
      })
    )
    if (v.label)
      head.append(
        Object.assign(document.createElement("span"), {
          className: "version-label",
          textContent: `★ ${v.label}`,
        })
      )
    const compare = Object.assign(document.createElement("button"), {
      type: "button",
      textContent: t.compareTitle,
    })
    compare.addEventListener("click", () => {
      closePassage()
      void openDiff(v)
    })
    head.append(compare)
    node.append(head)
    // 只列改动的行，前后不变的上下文不占地方
    for (const line of v.lines.filter((l) => l.type !== " "))
      node.append(
        Object.assign(document.createElement("div"), {
          className: line.type === "+" ? "added" : "removed",
          textContent: `${line.type === "+" ? "+" : "−"} ${line.text}`,
        })
      )
    return node
  }

  async function openPassage() {
    const { paper } = await berth.scripts.run(PAPERS, {
      action: "of",
      path: absPath,
    })
    if (!paper) return void berth.ui.notify(t.notInPaper)
    const { from, to } = view.state.selection.main
    const doc = view.state.doc
    // git 不算末尾换行后的空行；选区止于行首时那行不算
    const last = Math.max(1, doc.lines - (doc.line(doc.lines).length ? 0 : 1))
    const start = Math.min(doc.lineAt(from).number, last)
    const end = Math.min(
      Math.max(start, doc.lineAt(to > from ? to - 1 : to).number),
      last
    )
    $("passage-title").textContent = t.passageTitle(start, end)
    $("passage-warning").hidden = true
    $("passage-list").replaceChildren(
      Object.assign(document.createElement("li"), {
        className: "muted",
        textContent: t.loading,
      })
    )
    $("passage-panel").hidden = false
    await queue
    try {
      const content = view.state.doc.toString()
      const { versions } = await berth.scripts.run(HISTORY, {
        action: "passage",
        path: absPath,
        start,
        end,
        content,
      })
      lastRecorded = hash(content)
      context.notify()
      // 当前这几行里，有哪句在更早的某版被改掉过（又改回来了）
      const current = new Set()
      for (let i = start; i <= end; i++) {
        const text = doc.line(i).text.trim()
        if (text) current.add(text)
      }
      const reverted = versions
        .slice(1)
        .find((v) =>
          v.lines.some((l) => l.type === "-" && current.has(l.text.trim()))
        )
      $("passage-warning").textContent = reverted
        ? t.passageReverted(reverted.n, reverted.label)
        : ""
      $("passage-warning").hidden = !reverted
      $("passage-list").replaceChildren(
        ...(versions.length
          ? versions.map(passageEntry)
          : [
              Object.assign(document.createElement("li"), {
                className: "muted",
                textContent: t.passageEmpty,
              }),
            ])
      )
    } catch (error) {
      closePassage()
      void berth.ui.notify(error.message, "error")
    }
  }

  function closePassage() {
    $("passage-panel").hidden = true
    view.focus()
  }

  $("passage").textContent = t.passage
  $("passage").title = t.passageHint
  $("passage").hidden = !absPath || context.readOnly
  $("passage").addEventListener("click", () => void openPassage())
  $("passage-close").textContent = t.close
  $("passage-close").addEventListener("click", closePassage)

  // 侧栏「历史」经 berth.editor.request 调这些
  context.onRequest(async (method, input) => {
    if (method === "state")
      return {
        path: absPath,
        hash: hash(view.state.doc.toString()),
        readOnly: context.readOnly,
      }
    if (!absPath) throw new Error(t.noProject)
    if (method === "diff") return openDiff(input)
    if (method === "restore") return restore(input.id, input.n, input.all)
    throw new Error(`unknown request ${method}`)
  })

  // 打开时记一版：之后的每次修改都能对比、回退到这里
  void snapshot("open")
}

main().catch((error) => {
  console.error("[latex] failed to start", error)
  document.body.replaceChildren(
    Object.assign(document.createElement("div"), {
      className: "fatal",
      textContent: String(error?.message ?? error),
    })
  )
})
