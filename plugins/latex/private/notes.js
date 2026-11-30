// 论文注意点：用户边改边记、Agent 被纠正时记，写进论文主文件旁的 AGENTS.md「## 注意点」一节。
// AGENTS.md 是普通文件，跟论文目录走、进 git，任何 Agent 在这个目录里工作都会读；
// 同目录没有 CLAUDE.md 时顺带建一个 `@AGENTS.md`，Claude 也能读到。
//
//   berth tools run latex private/notes.js add <文件.tex> "<注意点>"
// 页面经 berth.scripts.run("private/notes.js", { path, note, excerpt?, line? }) 调用。

import { absolute } from "./paths.js"
import { findMain } from "./compile.js"
import { paperOf } from "./papers.js"

const SECTION = "## 注意点"
const TEMPLATE = `# 论文约定

Agent 修改本目录下的论文前先读这里。「注意点」是用户纠正过的写法，每条都要遵守；
用户再纠正你时，把新的一条追加到「注意点」末尾（\`berth tools run latex private/notes.js add <文件> "<注意点>"\`）。

${SECTION}
`
// ponytail: 反例只留一行前 200 字，够认出是哪句
const EXCERPT_MAX = 200

const dirname = (path) => path.replace(/\/[^/]*$/, "") || "/"

async function readOrNull(path) {
  try {
    return await berth.fs.readText(path)
  } catch (error) {
    if (error.reason === "not-found") return null
    throw error
  }
}

/** 一条注意点的 Markdown：`- 注意点`，有反例时下一行缩进写出处与原文。 */
export function entryOf(note, excerpt, where) {
  const text = note.replace(/\s+/g, " ").trim()
  const sample = (excerpt ?? "").replace(/\s+/g, " ").trim()
  if (!sample) return `- ${text}\n`
  const cut =
    sample.length > EXCERPT_MAX ? `${sample.slice(0, EXCERPT_MAX)}…` : sample
  return `- ${text}\n  反例（${where}）：${cut}\n`
}

/** 把 `entry` 放到「注意点」一节末尾（下一个 `## ` 标题前）；没有这一节就在文末补上。 */
export function insertEntry(doc, entry) {
  const lines = doc.split("\n")
  const start = lines.findIndex((line) => line.trim() === SECTION)
  if (start < 0) return `${doc.replace(/\n*$/, "\n\n")}${SECTION}\n\n${entry}`
  let end = lines.findIndex((line, i) => i > start && /^#{1,2} /.test(line))
  if (end < 0) end = lines.length
  // 插在本节最后一个非空行之后
  let at = end
  while (at > start + 1 && !lines[at - 1].trim()) at--
  const before = lines.slice(0, at).join("\n")
  const after = lines.slice(at).join("\n")
  const gap = at === start + 1 ? "\n\n" : "\n"
  return `${before}${gap}${entry}${after ? `\n${after.replace(/^\n*/, "")}` : ""}`
}

/** 记一条：返回 AGENTS.md 的绝对路径与是否新建。 */
export async function add({ path, note, excerpt, line }) {
  if (!path) throw new Error("notes needs path")
  if (!String(note ?? "").trim()) throw new Error("note is empty")
  const content = (await readOrNull(path)) ?? ""
  // 已添加的论文写进论文文件夹；否则主文件旁边
  const dir =
    (await paperOf(path))?.root ??
    dirname((await findMain(path, content)) ?? path)
  const file = `${dir}/AGENTS.md`
  const existing = await readOrNull(file)
  const where = `${path.startsWith(`${dir}/`) ? path.slice(dir.length + 1) : path}${line ? `:${line}` : ""}`
  await berth.fs.writeText(
    file,
    insertEntry(existing ?? TEMPLATE, entryOf(String(note), excerpt, where))
  )
  const claude = `${dir}/CLAUDE.md`
  const claudeText = await readOrNull(claude)
  if (claudeText == null) await berth.fs.writeText(claude, "@AGENTS.md\n")
  else if (!claudeText.includes("@AGENTS.md"))
    await berth.fs.writeText(
      claude,
      `${claudeText.replace(/\n*$/, "\n\n")}@AGENTS.md\n`
    )
  return { file, created: existing == null }
}

export default async function notes(input) {
  if (!Array.isArray(input)) return add(input ?? {})
  const [command, file, ...rest] = input
  if (command !== "add" || !file || !rest.length) {
    console.error(
      'usage: berth tools run latex private/notes.js add <file.tex> "<note>"'
    )
    return 2
  }
  try {
    const { file: written } = await add({
      path: absolute(file),
      note: rest.join(" "),
    })
    console.log(`noted in ${written}`)
    return 0
  } catch (error) {
    console.error(`notes failed: ${error.message}`)
    return 1
  }
}
