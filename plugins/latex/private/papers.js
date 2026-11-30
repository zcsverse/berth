// 论文登记：用户在侧栏「论文」里把哪个文件夹添加成论文，哪个就是论文——不按规则猜。
// 唯一来源是插件数据目录 papers.json：[{ root（论文文件夹绝对路径）, main（主文件，相对 root）}]。
// 版本记录（history.js）、编译主文件（compile.js）、注意点位置（notes.js）都从这里查。
//
//   berth tools run latex private/papers.js            列出已添加的论文
// 页面经 berth.scripts.run 调 list / of / add / remove / setMain / browse（见 default 导出）。

import { absolute } from "./paths.js"

const file = () => `${berth.storage.dir}/papers.json`
const trim = (path) => path.replace(/\/+$/, "") || "/"

export async function listPapers() {
  try {
    return JSON.parse(await berth.fs.readText(file()))
  } catch (error) {
    if (error.reason === "not-found") return []
    throw error
  }
}

const save = (papers) =>
  berth.fs.writeText(file(), JSON.stringify(papers, null, 1) + "\n")

/** 按论文文件夹找。 */
export async function paperAt(root) {
  return (await listPapers()).find((p) => p.root === trim(root)) ?? null
}

/** 文件属于哪篇论文（文件夹套文件夹时取最深的那篇）；不在任何论文里为 null。 */
export async function paperOf(path) {
  let best = null
  for (const paper of await listPapers())
    if (
      (path === paper.root || path.startsWith(`${paper.root}/`)) &&
      paper.root.length > (best?.root.length ?? -1)
    )
      best = paper
  return best
}

/** 一个文件夹下的子文件夹和 .tex（跳过隐藏的），供「添加论文」逐层找主文件。 */
async function browse(dir) {
  const folders = []
  const tex = []
  for (const name of (await berth.fs.list(dir)).sort()) {
    if (name.startsWith(".")) continue
    const stat = await berth.fs.stat(`${dir}/${name}`)
    if (stat?.kind === "dir") folders.push(name)
    else if (stat?.kind === "file" && /\.tex$/i.test(name)) tex.push(name)
  }
  return { folders, tex }
}

async function checkMain(root, main) {
  if (!main || !/\.tex$/i.test(main) || main.startsWith("/"))
    throw new Error("main must be a .tex file inside the paper folder")
  if ((await berth.fs.stat(`${root}/${main}`))?.kind !== "file")
    throw new Error(`${main} not found in ${root}`)
}

/**
 * - `list {under?}`：`{ papers }`；给了 `under`（如项目根）只列它下面的。
 * - `of {path}`：`{ paper }`，文件所属的论文，没有为 null。
 * - `add {root, main}`：添加（同一文件夹再加就是改主文件），返回 `{ paper }`。
 * - `remove {root}`：从列表移除；版本记录保留，再加回来历史还在。
 * - `setMain {root, main}`：改主文件。
 * - `browse {dir}`：`{ folders, tex }`，子文件夹名与 .tex 文件名。
 */
export default async function papers(input) {
  if (Array.isArray(input)) {
    for (const p of await listPapers()) console.log(`${p.root}\t${p.main}`)
    return 0
  }
  const action = input?.action ?? "list"
  if (action === "list") {
    const under = input.under && trim(input.under)
    const all = await listPapers()
    return {
      papers: under
        ? all.filter((p) => p.root === under || p.root.startsWith(`${under}/`))
        : all,
    }
  }
  if (action === "of") return { paper: await paperOf(input.path) }
  if (action === "browse") return browse(trim(input.dir))
  const root = trim(absolute(input.root ?? ""))
  const all = await listPapers()
  const rest = all.filter((p) => p.root !== root)
  if (action === "remove") {
    await save(rest)
    return { ok: true }
  }
  if (action === "add" || action === "setMain") {
    if (action === "setMain" && rest.length === all.length)
      throw new Error(`${root} is not a paper`)
    await checkMain(root, input.main)
    const paper = { root, main: input.main }
    await save([...rest, paper])
    return { paper }
  }
  throw new Error(`unknown action ${action}`)
}
