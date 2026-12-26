// @ts-check
/// <reference path="../../berth-plugin.d.ts" />
// agy 的标题命令：stdin 与状态栏同一份 JSON，stdout 写进终端标题，Berth 的标签与侧栏用它区分终端。
// 由 launch.js 经 `--settings` 只对本次会话生效。新会话还没有标题时写程序名，不留上一个会话的。

export default async function () {
  let title
  try {
    title = JSON.parse(await berth.process.stdin())?.conversation_title
  } catch {}
  console.log((typeof title === "string" && title.trim()) || "Antigravity CLI")
  return 0
}
