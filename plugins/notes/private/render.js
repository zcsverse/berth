// @ts-check
/// <reference path="../../berth-plugin.d.ts" />
// 把手写笔记整本渲染成 PNG，给 Agent 看手写内容：
//   berth tools run notes private/render.js <笔记.note.md> <输出.png>
// 相对路径按当前项目根解析；需要 Berth 窗口开着（由笔记本页面的 embed 模式出图）。

/** @param {string} path @param {string | undefined} root */
const resolve = (path, root) =>
  path.startsWith("/") || path.startsWith("~") || !root
    ? path
    : `${root}/${path}`

/** @param {string[]} argv */
export default async function (argv) {
  const [file, out] = argv
  if (!file || !out) {
    console.error(
      "用法: berth tools run notes private/render.js <笔记.note.md> <输出.png>"
    )
    return 2
  }
  const root = (await berth.env.project())?.root
  const result = await berth.editor.render(resolve(file, root), {
    out: resolve(out, root),
    format: "png",
  })
  console.log(result.out)
  return 0
}
