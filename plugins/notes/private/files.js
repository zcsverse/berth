// @ts-check
/// <reference path="../../berth-plugin.d.ts" />
// 笔记本「导入」列表：项目里的 PDF 与图片（相对项目根）。页面没有文件选择器能拿到项目路径，所以由脚本列。

const IMPORTABLE = /\.(pdf|png|jpe?g|gif|webp)$/i
const SKIP = new Set(["node_modules", "target", "dist", "build", "out"])
const MAX_DEPTH = 6
const MAX_FILES = 500
/** 最多看这么多个条目，大仓库不至于卡住 */
const MAX_VISITS = 20000

export default async function () {
  const project = await berth.env.project()
  if (!project) throw new Error("先打开一个项目")
  /** @type {string[]} */
  const found = []
  let visits = 0
  /** @param {string} rel @param {number} depth */
  async function walk(rel, depth) {
    const abs = rel ? `${project.root}/${rel}` : project.root
    for (const name of (await berth.fs.list(abs)).sort()) {
      if (found.length >= MAX_FILES || ++visits > MAX_VISITS) return
      if (name.startsWith(".") || SKIP.has(name)) continue
      const path = rel ? `${rel}/${name}` : name
      if (IMPORTABLE.test(name)) found.push(path)
      else if (depth < MAX_DEPTH && !name.includes(".")) {
        const stat = await berth.fs.stat(`${abs}/${name}`)
        if (stat?.kind === "dir") await walk(path, depth + 1)
      }
    }
  }
  await walk("", 0)
  return found
}
