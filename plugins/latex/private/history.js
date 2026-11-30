// 论文的版本记录：只记用户在侧栏「论文」里添加过的论文（papers.js），整个论文文件夹
// （.tex / .bib / .sty / 图片 / 表格…）一起记；不在任何论文里的文件不记。
// 编辑器打开、停笔、编译、外部（Agent）改写、定时扫描、回退时各记一版，侧栏里看每段改了什么、对比、回退。
// 记录是插件数据目录 papers/<论文文件夹编码>.git 的影子 git 仓库（--git-dir 指过去、--work-tree 指论文文件夹），
// 不碰项目自己的 .git；编译产物见 EXCLUDE。
//
//   berth tools run latex private/history.js list <论文里的文件或论文文件夹>
//   berth tools run latex private/history.js recent <同上> [<段数>]      最近几段改了什么（说明 + 改动）
//   berth tools run latex private/history.js note <同上> "<说明>"        Agent 改完一轮写一句说明
//   berth tools run latex private/history.js save <同上> "<名字>"       存一版并命名（如改稿前）
//   berth tools run latex private/history.js export <同上> <版本号>      导出那一版的论文包 zip
// 页面经 berth.scripts.run 调 list / get / snapshot / restore（见 default 导出）。

import { compile, findTex } from "./compile.js"
import { paperAt, paperOf } from "./papers.js"
import { absolute } from "./paths.js"

// 编译产物不记；主文件的 PDF 在 ensureRepo 里按名字补上（图片可能也是 PDF，不能一律排除）
const EXCLUDE = [
  "*.aux",
  "*.log",
  "*.out",
  "*.toc",
  "*.lof",
  "*.lot",
  "*.fls",
  "*.fdb_latexmk",
  "*.synctex.gz",
  "*.synctex(busy)",
  "*.bbl",
  "*.blg",
  "*.bcf",
  "*.run.xml",
  "*.xdv",
  "*.nav",
  "*.snm",
  "*.vrb",
  "*.idx",
  "*.ilg",
  "*.ind",
  ".DS_Store",
]

// 整篇回退后这么久内，编辑器因「文件被外部改写」补记的旧内容不再记，免得把刚回退的又记回去
const RESTORE_QUIET_MS = 15_000
// 相邻两版隔这么久以上算另一段写作
const SESSION_GAP_MS = 30 * 60_000
// git 的空树，第一段「从无到有」的对比起点
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
// 查「改回旧写法」时最多往回看这么多版
const REVERT_SCAN = 500
// recent 每段最多打印这么多行改动
const RECENT_DIFF_LINES = 120

/** 内容指纹（djb2），编辑器用它判断停笔时内容变没变。 */
export function hash(text) {
  let value = 5381
  for (let i = 0; i < text.length; i++)
    value = ((value << 5) + value + text.charCodeAt(i)) | 0
  return `${(value >>> 0).toString(36)}-${text.length}`
}

const dirname = (path) => path.replace(/\/[^/]*$/, "") || "/"
const basename = (path) => path.replace(/^.*\//, "")

const gitDir = (root) =>
  `${berth.storage.dir}/papers/${encodeURIComponent(root)}.git`

// 不受用户全局 git 配置影响：签名、钩子、换行转换都关掉
const GIT_CONFIG = [
  "-c",
  "user.name=Berth LaTeX",
  "-c",
  "user.email=latex@berth.local",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.autocrlf=false",
  "-c",
  "core.quotepath=false",
]

async function git(root, args, options = {}) {
  const argv = [
    `--git-dir=${gitDir(root)}`,
    `--work-tree=${root}`,
    ...GIT_CONFIG,
    ...args,
  ]
  // ponytail: 两个页面同时记版本会撞 index.lock，等一下重试一次；更频繁再加跨进程锁
  for (let attempt = 0; ; attempt++) {
    const result = await berth.process.exec("git", argv, {
      cwd: root,
      timeoutMs: 60_000,
      ...options,
    })
    if (result.code === 0 || options.allowFail) return result
    if (attempt === 0 && result.stderr.includes("index.lock")) {
      await new Promise((resolve) => setTimeout(resolve, 500))
      continue
    }
    throw new Error(
      `git ${args[0]} failed: ${result.stderr.trim() || `exit ${result.code}`}`
    )
  }
}

async function ensureRepo(root, main) {
  const dir = gitDir(root)
  if (!(await berth.fs.stat(`${dir}/HEAD`))) {
    await berth.fs.mkdir(dir)
    await git(root, ["init", "--quiet"])
  }
  // 用户改了主文件后补上新主文件的 PDF；只追加，以前主文件的 PDF 照样不记
  const exclude = `${dir}/info/exclude`
  const lines = (await berth.fs.readText(exclude).catch(() => ""))
    .split("\n")
    .filter(Boolean)
  const pdf = main ? [`/${main.replace(/\.tex$/i, "")}.pdf`] : []
  const next = [...new Set([...EXCLUDE, ...lines, ...pdf])]
  if (next.length !== lines.length)
    await berth.fs.writeText(exclude, next.join("\n") + "\n")
}

const hasHead = async (root) =>
  (
    await git(root, ["rev-parse", "--verify", "-q", "HEAD"], {
      allowFail: true,
    })
  ).code === 0

/**
 * 每一版：提交说明是一行 JSON（by / from / file）；名字（里程碑）存在 git notes 里，事后可起名、改名，
 * 不改提交。旧版本把名字写在提交说明的 label 里，没有 note 时沿用。新的在前。
 */
async function versionsOf(root) {
  if (!(await hasHead(root))) return []
  const { stdout } = await git(root, [
    "log",
    "--no-renames",
    "--numstat",
    "--format=%x1e%H%x1f%ct%x1f%s%x1f%N%x1d",
  ])
  const notes = await descriptions(root)
  const chunks = stdout.split("\x1e").filter((chunk) => chunk.trim())
  return chunks.map((chunk, index) => {
    const [head, rest] = chunk.split("\x1d")
    const [id, time, subject, note] = head.split("\x1f")
    let meta = {}
    try {
      meta = JSON.parse(subject)
    } catch {
      meta = { by: "manual", label: subject }
    }
    const label = note?.trim() || meta.label
    return {
      id,
      n: chunks.length - index,
      time: Number(time) * 1000,
      ...meta,
      label: label || undefined,
      note: notes.get(id),
      ...numstat(rest.split("\n")),
    }
  })
}

/** 说明（这一版改了什么，Agent 用 `note` 写）存在 notes 的 desc 引用里：`id → 文字`。 */
async function descriptions(root) {
  const { stdout } = await git(root, [
    "log",
    "--no-notes",
    "--notes=desc",
    "--format=%x1e%H%x1f%N",
  ])
  const map = new Map()
  for (const chunk of stdout.split("\x1e")) {
    const [id, text] = chunk.split("\x1f")
    if (text?.trim()) map.set(id, text.trim().replace(/\n+/g, "；"))
  }
  return map
}

/** 给某一版起名 / 改名；名字为空就去掉。 */
async function setLabel(root, id, label) {
  const text = String(label ?? "").trim()
  if (text) await git(root, ["notes", "add", "-f", "-m", text, id])
  else await git(root, ["notes", "remove", "--ignore-missing", id])
}

/** `git --numstat` 的行 → `{ files, added, removed }`。 */
function numstat(lines) {
  const files = lines
    .filter((line) => line.includes("\t"))
    .map((line) => {
      const [added, removed, path] = line.split("\t")
      const binary = added === "-"
      return {
        path,
        added: binary ? 0 : Number(added),
        removed: binary ? 0 : Number(removed),
        binary,
      }
    })
  return {
    files,
    added: files.reduce((sum, f) => sum + f.added, 0),
    removed: files.reduce((sum, f) => sum + f.removed, 0),
  }
}

/** 两版之间整篇改了什么；`from` 为空表示从无到 `to`。 */
async function changes(root, from, to) {
  const { stdout } = await git(root, [
    "diff",
    "--numstat",
    "--no-renames",
    from || EMPTY_TREE,
    to,
  ])
  return numstat(stdout.split("\n"))
}

/**
 * 按写作时段合并：相邻两版隔超过 SESSION_GAP_MS 就算新的一段。新的在前。
 * 每段带 `from`（上一段最后一版，第一段为 null）、`to`（这段最后一版）和这段整篇的改动。
 */
async function sessionsOf(root, versions) {
  const groups = []
  for (const v of [...versions].reverse()) {
    const last = groups[groups.length - 1]
    if (last && v.time - last[last.length - 1].time <= SESSION_GAP_MS)
      last.push(v)
    else groups.push([v])
  }
  const sessions = []
  let from = null
  for (const group of groups) {
    const end = group[group.length - 1]
    sessions.push({
      from,
      to: end.id,
      n: end.n,
      start: group[0].time,
      end: end.time,
      count: group.length,
      labels: group
        .filter((v) => v.label)
        .map((v) => ({ n: v.n, label: v.label })),
      notes: group.filter((v) => v.note).map((v) => ({ n: v.n, note: v.note })),
      ...(await changes(root, from, end.id)),
    })
    from = end.id
  }
  return sessions.reverse()
}

/** 论文文件夹里还没记下的改动，最近一次是多久前（毫秒）；没有改动为 null。 */
async function sinceLastChange(root) {
  const { stdout } = await git(root, [
    "status",
    "--porcelain",
    "-z",
    "--no-renames",
    "--untracked-files=all",
  ])
  let latest = null
  for (const entry of stdout.split("\0")) {
    const file = entry.slice(3)
    if (!file) continue
    const stat = await berth.fs.stat(`${root}/${file}`)
    if (stat?.mtimeMs) latest = Math.max(latest ?? 0, stat.mtimeMs)
  }
  return latest == null ? null : Date.now() - latest
}

/**
 * 最近 `count` 段写作，给 Agent 看：时间、里程碑名、说明、改了哪些文件，以及文本改动（每段最多
 * RECENT_DIFF_LINES 行）。新的在前。
 */
async function recent(root, count) {
  const versions = await versionsOf(root)
  const sessions = (await sessionsOf(root, versions)).slice(0, count)
  const out = [`paper ${root} · ${versions.length} versions`]
  for (const s of sessions) {
    const span =
      s.count > 1
        ? `${new Date(s.start).toISOString()} – ${new Date(s.end).toISOString()}`
        : new Date(s.end).toISOString()
    out.push("", `== #${s.n} ${span} · ${s.count} records`)
    for (const l of s.labels) out.push(`milestone #${l.n}: ${l.label}`)
    for (const n of s.notes) out.push(`note #${n.n}: ${n.note}`)
    out.push(
      `files: ${s.files.map((f) => (f.binary ? `${f.path} (binary)` : `${f.path} +${f.added} -${f.removed}`)).join(", ") || "(none)"}`
    )
    const { stdout } = await git(root, [
      "diff",
      "--no-renames",
      "--unified=1",
      s.from || EMPTY_TREE,
      s.to,
    ])
    const lines = stdout
      .split("\n")
      .filter(
        (line) =>
          !line.startsWith("index ") &&
          !line.startsWith("diff --git") &&
          !line.startsWith("Binary files")
      )
    out.push(...lines.slice(0, RECENT_DIFF_LINES))
    if (lines.length > RECENT_DIFF_LINES)
      out.push(
        `... ${lines.length - RECENT_DIFF_LINES} more lines (history.js passage <file> <line> for one passage)`
      )
  }
  return out.join("\n")
}

const relative = (root, path) =>
  path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path

/**
 * 记一版整个目录；`overlay` 给出某个文件尚未写盘的内容（编辑器里的）时以它为准。
 * 和上一版一样就不记；有名字时起在最新一版上。返回是否新记了一版。
 */
async function record(root, entry, overlay) {
  await git(root, ["add", "-A"])
  if (overlay) {
    const { stdout } = await git(root, ["hash-object", "-w", "--stdin"], {
      stdin: overlay.content,
    })
    await git(root, [
      "update-index",
      "--add",
      "--cacheinfo",
      `100644,${stdout.trim()},${overlay.file}`,
    ])
  }
  const head = await hasHead(root)
  const same =
    head &&
    (await git(root, ["diff", "--cached", "--quiet"], { allowFail: true }))
      .code === 0
  const { label, ...rest } = entry
  const meta = Object.fromEntries(
    Object.entries(rest).filter(([, value]) => value != null && value !== "")
  )
  if (!same)
    await git(root, [
      "commit",
      "--quiet",
      "--allow-empty",
      "--no-verify",
      "-m",
      JSON.stringify(meta),
    ])
  if (label) await setLabel(root, "HEAD", label)
  return !same
}

/**
 * 最新一版新加的句子里，有哪些在更早某版被删掉过（又改回来了）。新加的行太短或是注释不算。
 * ponytail: 每次新记一版扫一遍这些文件的全部历史（最多 REVERT_SCAN 版）；历史很长变慢再按文件缓存删掉的行。
 * 返回 `[{ text, file, id }]`，id 是最近一次删掉它的那版。
 */
async function revertedLines(root) {
  const parent = await git(root, ["rev-parse", "--verify", "-q", "HEAD~1"], {
    allowFail: true,
  })
  if (parent.code !== 0) return []
  const changed = (
    await git(root, ["diff", "--unified=0", "--no-renames", "HEAD~1", "HEAD"])
  ).stdout
  const added = new Map()
  const removedNow = new Set()
  const files = new Set()
  let file = null
  for (const line of changed.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line.slice(6)
      continue
    }
    if (line.startsWith("--- ")) continue
    const text = line.slice(1).trim()
    if (line[0] === "-") removedNow.add(text)
    else if (line[0] === "+" && text.length >= 12 && !text.startsWith("%")) {
      added.set(text, file)
      files.add(file)
    }
  }
  // 同一版里删了又加（挪了位置）不算
  for (const text of removedNow) added.delete(text)
  if (!added.size) return []
  const { stdout } = await git(root, [
    "log",
    "-p",
    "--unified=0",
    "--no-renames",
    `-n${REVERT_SCAN}`,
    "--format=%x1e%H",
    "HEAD~1",
    "--",
    ...files,
  ])
  const found = []
  for (const chunk of stdout.split("\x1e")) {
    const [id, ...lines] = chunk.split("\n")
    for (const line of lines) {
      if (line[0] !== "-" || line.startsWith("--- ")) continue
      const text = line.slice(1).trim()
      if (!added.has(text)) continue
      found.push({ text, file: added.get(text), id })
      added.delete(text)
    }
  }
  return found
}

const restoreMark = (root) => `${gitDir(root)}/berth-restored-at`

async function recentlyRestored(root) {
  const stat = await berth.fs.stat(restoreMark(root))
  return Boolean(stat && Date.now() - stat.mtimeMs < RESTORE_QUIET_MS)
}

/** 某一版里某个文件的内容；那一版没有这个文件时为空串。 */
async function contentAt(root, id, file) {
  if (!id) return ""
  const result = await git(root, ["show", `${id}:${file}`], {
    allowFail: true,
  })
  return result.code === 0 ? result.stdout : ""
}

/**
 * 一段文字（`file` 的第 start–end 行，按最新一版算）的历史：哪些版本动过它、每次改前改后。新的在前。
 * 用 `git log -L`，行移动了也跟得上。每版的 `lines` 是 `{ type: " " | "-" | "+", text }`。
 */
async function passageOf(root, file, start, end) {
  const numbers = new Map((await versionsOf(root)).map((v) => [v.id, v]))
  const { stdout } = await git(root, [
    "log",
    `-L${start},${end}:${file}`,
    "--format=%x1e%H",
  ])
  return stdout
    .split("\x1e")
    .filter((chunk) => chunk.trim())
    .map((chunk) => {
      const [id, ...rest] = chunk.split("\n")
      const at = rest.findIndex((line) => line.startsWith("@@"))
      const lines = rest
        .slice(at + 1)
        .filter((line) => /^[ +-]/.test(line))
        .map((line) => ({ type: line[0], text: line.slice(1) }))
      const { n, time, by, label, from } = numbers.get(id) ?? {}
      return { id, n, time, by, label, from, lines }
    })
}

/** 导出放哪：~/Downloads，没有就放论文目录旁边。 */
async function exportDir(root) {
  const home = berth.env.vars.HOME
  const downloads = home && `${home.replace(/\/+$/, "")}/Downloads`
  return downloads && (await berth.fs.stat(downloads))?.kind === "dir"
    ? downloads
    : dirname(root)
}

/**
 * 两版之间的 latexdiff PDF（新增标蓝、删除标红），给导师 / 合作者看改了什么。
 * 两版各解到插件数据目录 diffs/<论文>/old|new，`latexdiff --flatten` 把 \input 合进来生成对比 .tex，
 * 放进新版目录编译（图片、.sty 按新版找）；成品复制到导出目录 `<论文>-diff-v<a>-v<b>.pdf`。
 * 返回 `{ ok, pdf }`，失败时 `{ ok: false, reason | errors, tail }`。
 */
async function diffPdf(root, main, from, to = "HEAD") {
  const latexdiff = await findTex("latexdiff")
  if (!latexdiff) return { ok: false, reason: "no-latexdiff" }
  const work = `${berth.storage.dir}/diffs/${encodeURIComponent(root)}`
  await berth.fs.remove(work)
  for (const [id, side] of [
    [from, "old"],
    [to, "new"],
  ]) {
    await berth.fs.mkdir(`${work}/${side}`)
    await git(root, [
      "archive",
      "--format=tar",
      "-o",
      `${work}/${side}.tar`,
      id,
    ])
    const untar = await berth.process.exec(
      "tar",
      ["-xf", `${side}.tar`, "-C", side],
      { cwd: work }
    )
    if (untar.code !== 0) throw new Error(`tar failed: ${untar.stderr.trim()}`)
  }
  const result = await berth.process.exec(
    latexdiff,
    ["--flatten", `old/${main}`, `new/${main}`],
    {
      cwd: work,
      timeoutMs: 120_000,
      env: {
        PATH: `${dirname(latexdiff)}:${berth.env.vars.PATH ?? "/usr/bin:/bin"}`,
      },
    }
  )
  if (result.code !== 0)
    return { ok: false, errors: [], tail: result.stderr.trim() }
  const diffTex = `${work}/new/${main.replace(/\.tex$/i, "")}-diff.tex`
  await berth.fs.writeText(diffTex, result.stdout)
  const built = await compile({ path: diffTex })
  if (!built.ok || !built.pdf) return { ...built, ok: false }
  const [a, b] = [await numberOf(root, from), await numberOf(root, to)]
  const pdf = `${await exportDir(root)}/${basename(root)}-diff-v${a}-v${b}.pdf`
  await berth.fs.copy(built.pdf, pdf)
  return { ok: true, pdf }
}

/**
 * 把某一版整篇打成 zip（就是那一版的论文包，不含编译产物），放进 ~/Downloads，没有就放论文目录旁边。
 * 文件名 `<论文目录名>-v<版本号>[-<名字>].zip`，包里顶层是论文目录名。
 */
async function exportZip(root, id) {
  const version = (await versionsOf(root)).find((v) => v.id === id)
  if (!version) throw new Error(`no version ${id}`)
  const { n, label } = version
  const name = basename(root)
  const safe = `${name}-v${n}${label ? `-${label}` : ""}`.replace(
    /[\\/:*?"<>|\s]+/g,
    "-"
  )
  const path = `${await exportDir(root)}/${safe}.zip`
  await git(root, [
    "archive",
    "--format=zip",
    `--prefix=${name}/`,
    "-o",
    path,
    id,
  ])
  return { path }
}

async function numberOf(root, id) {
  const { stdout } = await git(root, ["rev-list", "--count", id])
  return Number(stdout.trim())
}

const NOT_A_PAPER =
  "not in a paper: add the paper folder in the LaTeX sidebar (Papers) first"

async function cli([command, target, ...rest]) {
  if (
    !target ||
    !["list", "recent", "note", "save", "export", "passage"].includes(command)
  ) {
    console.error(
      "usage: berth tools run latex private/history.js list <file-or-folder>\n" +
        "       berth tools run latex private/history.js recent <file-or-folder> [<sessions>]\n" +
        '       berth tools run latex private/history.js note <file-or-folder> "<what you changed>"\n' +
        '       berth tools run latex private/history.js save <file-or-folder> "<name>"\n' +
        "       berth tools run latex private/history.js export <file-or-folder> <n>\n" +
        "       berth tools run latex private/history.js passage <file> <start> [<end>]"
    )
    return 2
  }
  const path = absolute(target).replace(/\/+$/, "")
  const paper = await paperOf(path)
  if (!paper) throw new Error(NOT_A_PAPER)
  const { root, main } = paper
  await ensureRepo(root, main)
  if (command === "recent") {
    console.log(await recent(root, Math.max(1, Number(rest[0]) || 3)))
    return 0
  }
  if (command === "note") {
    const text = rest.join(" ").trim()
    if (!text) throw new Error("note is empty")
    // 先把这一轮的改动记成一版，说明挂在它上面（没有新改动就挂在最新一版）
    await record(root, { by: "agent" })
    await git(root, ["notes", "--ref=desc", "append", "-m", text, "HEAD"])
    const [latest] = await versionsOf(root)
    console.log(`${root}: note added to version #${latest.n}`)
    return 0
  }
  if (command === "save") {
    const label = rest.join(" ").trim() || undefined
    await record(root, { by: "manual", label })
    const [latest] = await versionsOf(root)
    console.log(`${root}: saved as version #${latest.n}`)
    return 0
  }
  if (command === "passage") {
    // 先记一版，行号按磁盘上的当前内容算
    await record(root, { by: "scan" })
    const start = Number(rest[0])
    const end = Number(rest[1] ?? rest[0])
    if (!(start >= 1 && end >= start)) throw new Error("bad line range")
    for (const v of await passageOf(root, relative(root, path), start, end)) {
      console.log(
        `#${v.n} ${new Date(v.time).toISOString()} ${v.by}` +
          (v.label ? ` 「${v.label}」` : "")
      )
      for (const line of v.lines)
        if (line.type !== " ") console.log(`  ${line.type} ${line.text}`)
    }
    return 0
  }
  if (command === "export") {
    const version = (await versionsOf(root)).find(
      (v) => v.n === Number(rest[0])
    )
    if (!version) throw new Error(`no version #${rest[0]}`)
    console.log((await exportZip(root, version.id)).path)
    return 0
  }
  for (const v of await versionsOf(root))
    console.log(
      `#${v.n} ${new Date(v.time).toISOString()} ${v.by} +${v.added} -${v.removed}` +
        (v.label ? ` 「${v.label}」` : "") +
        `\n    ${v.files.map((f) => f.path).join(", ")}`
    )
  return 0
}

/**
 * 论文由 `root`（论文文件夹）或 `path`（论文里某个文件的绝对路径）指定；`file` 是论文里的文件（相对论文文件夹），
 * 缺省为 `path` 那个文件。版本 `by`：`open` 打开时、`edit` 停笔、`compile` 编译、`external` 被外部（Agent）改写、
 * `scan` 定时扫描发现的变动、`agent` Agent 写说明时、`before` 回退前的存档、`restore` 回到旧版（`from` 为版本号；`file` 为只回退了这个文件）、
 * `manual` 手动存。
 * - `list`：`{ root, main, versions, sessions }`，新的在前；每版带 `files`（改了哪些文件、增删行数），
 *   `sessions` 是按写作时段合并的段落（见 sessionsOf）。
 * - `get {id, file?}`：`{ content }`；`id` 为空得空串。
 * - `changes {from, to?}`：两版之间整篇的 `{ files, added, removed }`，`to` 缺省为最新一版。
 * - `export {id}`：那一版的论文包 zip，返回 `{ path }`。
 * - `label {id, label}`：给那一版起名（成为里程碑），`label` 为空去掉名字。
 * - `diffpdf {from, to?}`：两版之间的 latexdiff PDF（见 diffPdf），`to` 缺省为最新一版。
 * - `passage {start, end, content?}`：`file` 第 start–end 行这段的历史 `{ versions }`（见 passageOf）；
 *   给了 `content`（编辑器里的内容）先记一版。
 * - `snapshot {by, content?, label?, settleMs?}`：记一版（没变就不记），返回 `{ recorded }`（是否新记了一版，
 *   不带版本列表）；`content` 是 `file` 未写盘的内容。
 *   给了 `settleMs`（定时扫描用）时，最近 settleMs 内还有文件在变就先不记，返回 `pending: true`。
 *   文件不在任何论文里时什么也不做，返回 `{ paper: null }`。
 *   新记了一版时带 `reverted: [{ text, file, n, label }]`：这版新加、但在 #n 被删掉过的句子。
 * - `restore {id, content?, all?}`：先记当前，再回到那一版——`all` 整篇（写盘、删掉那一版没有的
 *   文件），否则只回 `file`（由页面写回）。返回 `file` 在那一版的 `content` 与列表。
 */
export default async function history(input) {
  if (Array.isArray(input)) {
    try {
      return await cli(input)
    } catch (error) {
      console.error(`history failed: ${error.message}`)
      return 1
    }
  }
  const action = input?.action ?? "list"
  const paper = input?.root
    ? await paperAt(input.root)
    : input?.path
      ? await paperOf(input.path)
      : null
  if (!paper) {
    if (action === "snapshot") return { paper: null }
    throw new Error(NOT_A_PAPER)
  }
  const { root, main } = paper
  const file = input.file ?? (input.path ? relative(root, input.path) : null)
  const summary = async () => ({ root, main, versions: await versionsOf(root) })
  if (action === "list") {
    const versions = await versionsOf(root)
    return { root, main, versions, sessions: await sessionsOf(root, versions) }
  }
  await ensureRepo(root, main)
  if (action === "get")
    return { content: await contentAt(root, input.id, file) }
  if (action === "changes") return changes(root, input.from, input.to ?? "HEAD")
  if (action === "export") return exportZip(root, input.id)
  if (action === "label") {
    await setLabel(root, input.id, input.label)
    return summary()
  }
  if (action === "diffpdf")
    return diffPdf(root, main, input.from, input.to ?? undefined)
  if (action === "passage") {
    // 先把编辑器里的内容记上，行号才与最新一版对得上
    if (input.content != null)
      await record(
        root,
        { by: "edit", file },
        { file, content: String(input.content) }
      )
    return {
      versions: await passageOf(root, file, input.start, input.end),
    }
  }
  const overlay =
    file && input.content != null
      ? { file, content: String(input.content) }
      : null
  if (action === "snapshot") {
    // 外部改写前补记编辑器里的旧内容：刚整篇回退过就是回退前的，不记
    if (input.by === "edit" && overlay && input.unsaved)
      if (await recentlyRestored(root)) return { recorded: false }
    const by = input.by ?? "edit"
    // 扫描时等改动停下来（Agent 一轮批量修改合成一版）：最近 settleMs 内还有文件在变就先不记
    if (input.settleMs) {
      const since = await sinceLastChange(root)
      if (since != null && since < input.settleMs)
        return { recorded: false, pending: true }
    }
    const recorded = await record(
      root,
      {
        by,
        label: String(input.label ?? "").trim() || undefined,
        file: file ?? undefined,
      },
      overlay
    )
    // 不带版本列表：扫描每 30 秒一次，列表由侧栏收到 notify 后自己 list
    const result = { recorded }
    // 回退本来就是回到旧写法，不提醒
    if (recorded && by !== "restore" && by !== "before") {
      const reverted = await revertedLines(root)
      const versions = reverted.length ? await versionsOf(root) : []
      result.reverted = reverted.map(({ id, ...rest }) => {
        const v = versions.find((item) => item.id === id)
        return { ...rest, n: v?.n, label: v?.label }
      })
    }
    return result
  }
  if (action === "restore") {
    const n = await numberOf(root, input.id)
    await record(root, { by: "before", file: file ?? undefined }, overlay)
    if (input.all) {
      await berth.fs.writeText(restoreMark(root), String(Date.now()))
      const { stdout } = await git(root, [
        "diff",
        "--name-only",
        "--no-renames",
        "--diff-filter=A",
        input.id,
        "HEAD",
      ])
      await git(root, ["checkout", input.id, "--", "."])
      for (const extra of stdout.split("\n").filter(Boolean))
        await berth.fs.remove(`${root}/${extra}`)
      await record(root, { by: "restore", from: n })
      return {
        content: file ? await contentAt(root, input.id, file) : null,
        ...(await summary()),
      }
    }
    if (!file) throw new Error("restore needs file or all")
    const content = await contentAt(root, input.id, file)
    await record(root, { by: "restore", from: n, file }, { file, content })
    return { content, ...(await summary()) }
  }
  throw new Error(`unknown action ${action}`)
}
