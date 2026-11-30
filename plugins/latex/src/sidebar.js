// 侧栏「论文」：当前项目里用户添加过的论文（papers.js 登记，不按规则猜），选中一篇看它的历史。
// 添加：「+ 添加论文」逐层找到主文件点一下（它所在的文件夹就是论文），或从文件树把主文件 / 文件夹拖进来。
// 历史按写作时段合并成一段一段，可事后给任意一段起名作里程碑；顶栏页签切「历史 / 里程碑」。
// 对比面板「从 / 到」任选两版，可下载论文包 zip、生成对比 PDF、整篇回退。记录在 private/history.js；
// 对比单个文件经 berth.editor.request 交给编辑器（main.js 的 onRequest），编辑器记完版本会 notify 这里重读。
import { TEXT, timeOf } from "./text.js"

const HISTORY = "private/history.js"
const PAPERS = "private/papers.js"
const $ = (id) => document.getElementById(id)
const EDITABLE = /\.(tex|bib)$/i
const basename = (path) => path.replace(/^.*\//, "")
const dirname = (path) => path.replace(/\/[^/]*$/, "") || "/"

// 线条图标（lucide 同款路径），颜色跟文字走
const ICONS = {
  book: '<path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H20v20H6.5a2.5 2.5 0 0 1 0-5H20"/>',
  folder:
    '<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',
  up: '<path d="m15 18-6-6 6-6"/>',
  plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
  star: '<path d="M11.5 2.3a.5.5 0 0 1 .9 0l2.3 4.7a2 2 0 0 0 1.5 1.1l5.2.8a.5.5 0 0 1 .3.9l-3.8 3.6a2 2 0 0 0-.6 1.8l.9 5.1a.5.5 0 0 1-.7.6l-4.6-2.4a2 2 0 0 0-1.9 0l-4.6 2.4a.5.5 0 0 1-.7-.6l.9-5.1a2 2 0 0 0-.6-1.8L2.1 9.8a.5.5 0 0 1 .3-.9l5.2-.8A2 2 0 0 0 9 7Z"/>',
}

function icon(name) {
  const node = document.createElement("span")
  node.className = "icon"
  node.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`
  return node
}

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

const stats = (added, removed) =>
  el(
    "span",
    { class: "stats" },
    el("span", { class: "added" }, `+${added}`),
    el("span", { class: "removed" }, `−${removed}`)
  )

async function main() {
  await berth.ready
  const t = TEXT[berth.ui.locale.startsWith("zh") ? "zh-CN" : "en"]
  const time = (value) => timeOf(berth.ui.locale, value)

  const model = {
    // 项目根（绝对）
    project: null,
    // 当前编辑器的文件（相对项目根）
    activePath: null,
    papers: [],
    // 选中的论文文件夹（绝对）；不跟着当前打开的文件跳
    selected: null,
    versions: [],
    sessions: [],
    // 顶栏页签：history | milestones
    tab: "history",
    // 对比：from / to 是版本 id，from 为空 = 开始前，to 为空 = 最新；changes 是两版之间的改动
    compare: null,
    // 找主文件：{ root（改主文件时固定为那篇论文，添加时为 null）, dir, folders, tex }
    browsing: null,
    // 正在起名的版本 id
    naming: null,
  }

  const run = (script, input) =>
    berth.scripts.run(script, input).catch((error) => {
      void berth.ui.notify(error.message, "error")
      throw error
    })
  const quiet = (promise) => void promise.catch(() => {})

  const versionOf = (id) => model.versions.find((v) => v.id === id)
  // 绝对路径 → 相对项目根（项目外保持绝对）
  const projectPath = (abs) =>
    model.project && abs.startsWith(`${model.project}/`)
      ? abs.slice(model.project.length + 1)
      : abs
  const absoluteOf = (path) =>
    path.startsWith("/") ? path : `${model.project}/${path}`

  // ───── 论文列表 ─────
  async function loadPapers() {
    const project = await berth.env.project().catch(() => null)
    model.project = project ? project.root.replace(/\/+$/, "") : null
    const file = await berth.editor.active().catch(() => null)
    model.activePath = file?.path ?? null
    model.papers = model.project
      ? (await run(PAPERS, { action: "list", under: model.project })).papers
      : []
    if (!model.papers.some((p) => p.root === model.selected)) {
      // 初次进来选当前文件所在的论文，没有就选第一篇
      const active = model.activePath && absoluteOf(model.activePath)
      model.selected =
        model.papers.find((p) => active?.startsWith(`${p.root}/`))?.root ??
        model.papers[0]?.root ??
        null
      model.compare = null
    }
  }

  async function loadHistory() {
    model.versions = []
    model.sessions = []
    if (!model.selected) return
    const result = await run(HISTORY, { action: "list", root: model.selected })
    model.versions = result.versions
    model.sessions = result.sessions
  }

  async function refresh() {
    await loadPapers()
    await loadHistory()
    // 有新版本时重算对比（「最新」变了）
    if (model.compare) return setCompare(model.compare.from, model.compare.to)
    render()
  }

  async function select(root) {
    if (root === model.selected) return
    model.selected = root
    model.compare = null
    model.naming = null
    await loadHistory()
    render()
  }

  // ───── 添加论文 / 改主文件：逐层找到主文件点一下 ─────
  async function browse(dir, root = model.browsing?.root ?? null) {
    const { folders, tex } = await run(PAPERS, { action: "browse", dir })
    model.browsing = { root, dir, folders, tex }
    render()
  }

  // 点了主文件：添加时它所在的文件夹就是论文；改主文件时相对那篇论文
  async function chooseMain(path) {
    const root = model.browsing?.root
    if (root) {
      const main = path.slice(root.length + 1)
      await run(PAPERS, { action: "setMain", root, main })
      void berth.ui.notify(t.mainChanged(basename(root), main))
    } else {
      await run(PAPERS, {
        action: "add",
        root: dirname(path),
        main: basename(path),
      })
      void berth.ui.notify(
        t.paperAdded(basename(dirname(path)), basename(path))
      )
    }
    model.browsing = null
    model.selected = root ?? dirname(path)
    model.compare = null
    await refresh()
  }

  async function removePaper(p) {
    await run(PAPERS, { action: "remove", root: p.root })
    model.selected = null
    await refresh()
    void berth.ui.notify(t.paperRemoved(basename(p.root)))
  }

  function browsePanel() {
    const b = model.browsing
    // 改主文件时不出论文文件夹；添加时不出项目
    const top = b.root ?? model.project
    const row = (iconName, label, onclick, extra) =>
      el(
        "li",
        {},
        el(
          "button",
          { class: "row", onclick },
          icon(iconName),
          el("span", { class: "row-name" }, label),
          extra
        )
      )
    return el(
      "div",
      { id: "add-panel" },
      el("div", { class: "panel-title" }, b.root ? t.pickNewMain : t.pickMain),
      el("div", { class: "muted small" }, t.pickMainHint),
      el("div", { class: "crumb" }, projectPath(b.dir) || "/"),
      el(
        "ul",
        { class: "rows" },
        b.dir !== top
          ? row("up", t.up, () => quiet(browse(dirname(b.dir))))
          : null,
        ...b.folders.map((name) =>
          row("folder", name, () => quiet(browse(`${b.dir}/${name}`)))
        ),
        ...b.tex.map((name) =>
          row(
            "file",
            name,
            () => quiet(chooseMain(`${b.dir}/${name}`)),
            el("span", { class: "row-hint on-hover" }, t.setAsMain)
          )
        ),
        !b.folders.length && !b.tex.length
          ? el("li", { class: "empty" }, t.nothingHere)
          : null
      ),
      el(
        "div",
        { class: "actions" },
        el(
          "button",
          {
            onclick: () => {
              model.browsing = null
              render()
            },
          },
          t.cancel
        )
      )
    )
  }

  const paperRow = (p) => {
    const selected = p.root === model.selected
    return el(
      "li",
      { class: selected ? "selected" : null },
      el(
        "button",
        {
          class: "row paper",
          "aria-pressed": String(selected),
          onclick: () => quiet(select(p.root)),
        },
        icon("book"),
        el(
          "span",
          { class: "row-text" },
          el("span", { class: "row-name" }, basename(p.root)),
          el(
            "span",
            { class: "row-sub" },
            `${projectPath(p.root)} · ${t.mainIs(p.main)}`
          )
        ),
        selected
          ? el(
              "span",
              { class: "row-hint" },
              t.versionCount(model.versions.length)
            )
          : null
      ),
      selected && !model.browsing
        ? el(
            "div",
            { class: "row-actions" },
            el(
              "button",
              {
                class: "link",
                onclick: () => quiet(browse(p.root, p.root)),
              },
              t.changeMain
            ),
            el(
              "button",
              {
                class: "link",
                title: t.removeHint,
                onclick: () => quiet(removePaper(p)),
              },
              t.removePaper
            )
          )
        : null
    )
  }

  // ───── 起名（里程碑）─────
  async function saveLabel(id, label) {
    model.naming = null
    await run(HISTORY, { action: "label", root: model.selected, id, label })
    await refresh()
  }

  function nameInput(v) {
    const input = el("input", {
      class: "name-input",
      value: v.label ?? "",
      placeholder: t.namePlaceholder,
      maxlength: "80",
      onkeydown: (event) => {
        if (event.key === "Enter") quiet(saveLabel(v.id, event.target.value))
        else if (event.key === "Escape") {
          model.naming = null
          render()
        }
      },
      onblur: () => {
        if (model.naming !== v.id) return
        model.naming = null
        render()
      },
    })
    requestAnimationFrame(() => input.focus())
    return input
  }

  const nameButton = (v) =>
    el(
      "button",
      {
        class: "name-button",
        title: v.label ? t.renameHint : t.nameHint,
        "aria-label": v.label ? t.renameHint : t.nameHint,
        onclick: () => {
          model.naming = v.id
          render()
        },
      },
      icon("star")
    )

  // ───── 对比 ─────
  async function setCompare(from, to) {
    model.compare = { from, to, changes: null }
    render()
    try {
      const changes = await run(HISTORY, {
        action: "changes",
        root: model.selected,
        from,
        to: to ?? undefined,
      })
      // 期间换了对比范围就丢掉
      if (model.compare?.from === from && model.compare?.to === to) {
        model.compare.changes = changes
        render()
      }
    } catch {}
  }

  // 在编辑器里看一个文件在两版之间的差异
  async function openFileDiff(file) {
    const path = projectPath(`${model.selected}/${file}`)
    if (!EDITABLE.test(path)) return void berth.files.open(path)
    if (path !== model.activePath) {
      await berth.files.open(path)
      // 等新打开的编辑器就绪再请它对比
      for (let i = 0; i < 20; i++) {
        const ready = await berth.editor
          .request(path, "state")
          .catch(() => null)
        if (ready) break
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
    }
    const { from, to } = model.compare
    const left = versionOf(from)
    await berth.editor
      .request(path, "diff", {
        id: from,
        n: left?.n,
        time: left?.time,
        ...(to ? { to, toN: versionOf(to)?.n } : {}),
      })
      .catch((error) => void berth.ui.notify(error.message, "error"))
  }

  async function exportVersion(v) {
    const { path } = await run(HISTORY, {
      action: "export",
      root: model.selected,
      id: v.id,
    })
    void berth.ui.notify(t.exported(path))
  }

  async function restoreAll(v) {
    await run(HISTORY, {
      action: "restore",
      root: model.selected,
      id: v.id,
      all: true,
    })
    void berth.ui.notify(t.restoredAll(v.n))
    model.compare = null
    await refresh()
  }

  async function diffPdf(button) {
    const { from, to } = model.compare
    button.disabled = true
    button.textContent = t.diffPdfRunning
    try {
      const result = await run(HISTORY, {
        action: "diffpdf",
        root: model.selected,
        from,
        to: to ?? undefined,
      })
      if (result.ok) {
        void berth.ui.notify(t.exported(result.pdf))
        await berth.files.open(result.pdf)
      } else {
        // latexdiff 的标记要用额外宏包，TinyTeX 常缺：直接告诉用户怎么装
        const missing = result.errors
          ?.map((e) => /File `([^']+)' not found/.exec(e.message)?.[1])
          .find(Boolean)
        const reason =
          t.reasons[result.reason] ??
          (missing && t.missingFile(missing)) ??
          result.errors?.[0]?.message ??
          result.tail?.split("\n").find(Boolean) ??
          t.diffPdfFailed
        void berth.ui.notify(`${t.diffPdfFailed}：${reason}`, "error")
      }
    } catch {
    } finally {
      button.disabled = false
      button.textContent = t.diffPdf
    }
  }

  const option = (v, selected) =>
    el(
      "option",
      { value: v.id, selected: v.id === selected },
      `#${v.n} · ${time(v.time)}${v.label ? ` · ${v.label}` : ""}`
    )

  function comparePanel() {
    const { from, to, changes } = model.compare
    const left = versionOf(from)
    const select = (value, first, onchange) =>
      el(
        "select",
        { onchange: (event) => onchange(event.target.value || null) },
        el("option", { value: "", selected: !value }, first),
        ...model.versions.map((v) => option(v, value))
      )
    return el(
      "div",
      { id: "compare" },
      el(
        "div",
        { class: "compare-range" },
        el("span", { class: "muted" }, t.compareFrom),
        select(from, t.beginning, (value) => quiet(setCompare(value, to))),
        el("span", { class: "muted" }, t.compareTo),
        select(to, t.latest, (value) => quiet(setCompare(from, value))),
        el(
          "button",
          {
            class: "compare-close",
            title: t.closeDiff,
            "aria-label": t.closeDiff,
            onclick: () => {
              model.compare = null
              render()
            },
          },
          "×"
        )
      ),
      !changes
        ? el("p", { class: "muted" }, t.loading)
        : changes.files.length
          ? el(
              "ul",
              { class: "rows" },
              ...changes.files.map((f) =>
                el(
                  "li",
                  {},
                  el(
                    "button",
                    {
                      class: "row",
                      title: EDITABLE.test(f.path)
                        ? t.compareTitle
                        : t.openFile,
                      onclick: () => quiet(openFileDiff(f.path)),
                    },
                    icon("file"),
                    el("span", { class: "row-name" }, f.path),
                    f.binary
                      ? el("span", { class: "row-hint" }, t.binary)
                      : stats(f.added, f.removed)
                  )
                )
              )
            )
          : el("p", { class: "muted" }, t.noChanges),
      // 下载 / 回退针对「从」那一版
      left
        ? el(
            "div",
            { class: "actions" },
            el(
              "button",
              { onclick: () => quiet(exportVersion(left)) },
              t.exportZip(left.n)
            ),
            el(
              "button",
              {
                title: t.diffPdfHint,
                onclick: (event) => void diffPdf(event.currentTarget),
              },
              t.diffPdf
            ),
            el(
              "button",
              { onclick: () => quiet(restoreAll(left)) },
              t.restoreAll(left.n)
            )
          )
        : null
    )
  }

  const isSelected = (from, to) =>
    model.compare?.from === from && model.compare?.to === to

  // 版本行：主体是一个按钮（点开对比），右边 ☆ 起名；起名时整行换成输入框
  function versionItem(v, { pressed, onclick, body }) {
    if (v && model.naming === v.id)
      return el("li", { class: "row-item naming" }, nameInput(v))
    return el(
      "li",
      { class: "row-item" },
      el(
        "button",
        { class: "row version", "aria-pressed": String(pressed), onclick },
        el("span", { class: "row-text" }, ...body)
      ),
      v ? nameButton(v) : null
    )
  }

  // 一段写作：点开看这段整篇改了什么；☆ 给这段（的最后一版）起名
  const sessionRow = (s) =>
    versionItem(versionOf(s.to), {
      pressed: isSelected(s.from, s.to),
      onclick: () => quiet(setCompare(s.from, s.to)),
      body: [
        el(
          "span",
          { class: "row-name" },
          s.count > 1 ? `${time(s.start)} – ${time(s.end)}` : time(s.end)
        ),
        el(
          "span",
          { class: "row-sub" },
          `#${s.n} · ${t.sessionCount(s.count)} · ${t.fileCount(s.files.length)}`,
          stats(s.added, s.removed)
        ),
        s.labels.length
          ? el(
              "span",
              { class: "version-label" },
              s.labels.map((l) => `★ ${l.label}`).join("  ")
            )
          : null, // Agent 写的说明：这一轮改了什么
        ...(s.notes ?? []).map((n) =>
          el("span", { class: "version-note", title: n.note }, n.note)
        ),
      ],
    })

  // 里程碑：点开看从它到最新改了什么
  const milestoneRow = (v) =>
    versionItem(v, {
      pressed: isSelected(v.id, null),
      onclick: () => quiet(setCompare(v.id, null)),
      body: [
        el("span", { class: "row-name version-label" }, `★ ${v.label}`),
        el("span", { class: "row-sub" }, `#${v.n} · ${time(v.time)}`),
      ],
    })

  function render() {
    const { versions, sessions } = model
    const addRow = el(
      "li",
      {},
      el(
        "button",
        {
          class: "row add",
          onclick: () => quiet(browse(model.project, null)),
        },
        icon("plus"),
        el("span", { class: "row-name" }, t.addPaper)
      )
    )
    $("paper-list").replaceChildren(
      ...model.papers.map(paperRow),
      ...(model.project
        ? [
            ...(model.papers.length || model.browsing
              ? []
              : [el("li", { class: "empty" }, t.noPapers)]),
            ...(model.browsing ? [] : [addRow]),
          ]
        : [el("li", { class: "empty" }, t.noProjectOpen)])
    )
    $("add-slot").replaceChildren(...(model.browsing ? [browsePanel()] : []))
    const shown = Boolean(model.selected) && !model.browsing
    $("history").hidden = !shown
    if (!shown) return
    $("compare-slot").replaceChildren(
      ...(model.compare ? [comparePanel()] : [])
    )
    const milestones = model.tab === "milestones"
    const rows = milestones
      ? versions.filter((v) => v.label).map(milestoneRow)
      : sessions.map(sessionRow)
    const empty = milestones ? t.noMilestones : t.empty
    $("history-list").replaceChildren(
      ...(rows.length ? rows : [el("li", { class: "empty" }, empty)])
    )
  }

  // 视图选项放宿主顶栏
  void berth.ui.setHeaderTabs?.(
    [
      { id: "history", label: t.tabHistory },
      { id: "milestones", label: t.tabMilestones },
    ],
    model.tab
  )
  berth.ui.onHeaderTab?.((id) => {
    model.tab = id
    model.naming = null
    render()
  })
  // 从文件树拖进来：主文件 .tex 直接添加；文件夹就从那里开始找主文件
  berth.ui.context.onDrop?.((item) => {
    const path = absoluteOf(item.path).replace(/\/+$/, "")
    if (item.kind === "dir") return quiet(browse(path, null))
    if (/\.tex$/i.test(path)) {
      model.browsing = null
      return quiet(chooseMain(path))
    }
    void berth.ui.notify(t.dropHint)
  })
  berth.editor.onChange(() => quiet(refresh()))
  await refresh()
}

main().catch((error) => {
  console.error("[latex] sidebar failed to start", error)
  document.body.replaceChildren(
    Object.assign(document.createElement("div"), {
      className: "fatal",
      textContent: String(error?.message ?? error),
    })
  )
})
