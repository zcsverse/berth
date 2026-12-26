/**
 * Berth Agent Status
 *
 * 把 Pi 的生命周期交给 `berth group hook <事件>`（stdin 是与 Claude Code / Codex 同形的 hook JSON）：
 * 它往终端写 OSC 9;4 进度 / OSC 9 通知（termd 解析为 pane_agent_state），记下会话，
 * 一轮结束把回答贴回群组。
 *
 * 另把当前会话的主题写进终端标题，Berth 的标签与侧栏用它区分终端：会话名（`/name`）→ 第一条用户消息 → 「Pi」。
 */

import { spawn } from "node:child_process"
import { mkdir, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent"

// 通知文本不能含控制字符，否则会截断 OSC
const clean = (text: string) => text.replace(/[\x00-\x1f\x7f]+/g, " ").trim()

// 逐个串行：一轮很短时 turn-end 不能抢在 turn-start 前写状态。
let queue: Promise<void> = Promise.resolve()

/** 失败、没装 berth 都静默：不影响 Pi。 */
const hook = (event: string, payload: Record<string, unknown>) => {
  queue = queue.then(
    () =>
      new Promise<void>((resolve) => {
        try {
          const child = spawn("berth", ["group", "hook", event], {
            stdio: ["pipe", "ignore", "ignore"],
          })
          child.on("error", () => resolve())
          child.on("close", () => resolve())
          child.stdin.on("error", () => {})
          child.stdin.end(JSON.stringify(payload))
        } catch {
          resolve()
        }
      })
  )
}

/** 第一个有字的行，最多 60 字。 */
const topicOf = (text: string) => {
  const line = text.split("\n").map(clean).find(Boolean) ?? ""
  return Array.from(line).slice(0, 60).join("")
}

type Content = { type: string; text?: string }

const textOf = (content: string | Content[] | undefined) =>
  typeof content === "string"
    ? content
    : (content ?? [])
        .filter((part) => part.type === "text")
        .map((part) => part.text ?? "")
        .join("\n")

/** 会话里第一条用户消息的主题；还没说过话为空。 */
const firstTopic = (entries: readonly unknown[]) => {
  for (const entry of entries) {
    const { type, message } = entry as {
      type?: string
      message?: { role?: string; content?: string | Content[] }
    }
    if (type !== "message" || message?.role !== "user") continue
    const topic = topicOf(textOf(message.content))
    if (topic) return topic
  }
  return ""
}

/** 这一轮最后一条助手消息的正文。 */
const lastReply = (messages: readonly unknown[]) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as {
      role?: string
      content?: string | Content[]
    }
    if (message.role !== "assistant") continue
    const text = textOf(message.content)
    if (text.trim()) return text
  }
  return undefined
}

/** 会话的上下文上限：会话文件里没有，`berth_sessions` 的 usage 从这里取（约定见 docs/agent-contracts.md）。 */
const saveWindow = async (ctx: ExtensionContext) => {
  const window = ctx.model?.contextWindow
  if (!window) return
  const dir = join(homedir(), ".cache/berth/context-window")
  try {
    await mkdir(dir, { recursive: true })
    await writeFile(
      join(dir, ctx.sessionManager.getSessionId()),
      JSON.stringify({ window })
    )
  } catch {
    // 写不了就只是不显示上限
  }
}

export default function (pi: ExtensionAPI) {
  let reply: string | undefined
  let session: Record<string, unknown> = {}
  let topic = ""

  // Pi 在 session_start、改名的处理都跑完后写自己的「π - 目录」，没有事件可等：随后再写两次盖过它。
  let retries: ReturnType<typeof setTimeout>[] = []
  const showTitle = (ctx: ExtensionContext, name?: string) => {
    retries.forEach(clearTimeout)
    retries = []
    if (!ctx.hasUI) return
    const title = clean(name ?? "") || topic || "Pi"
    const write = () => ctx.ui.setTitle(title)
    write()
    retries = [300, 3000].map((ms) => setTimeout(write, ms).unref())
  }
  // 会话切换后旧的 ctx 不能再用
  pi.on("session_shutdown", async () => retries.forEach(clearTimeout))

  pi.on("session_start", async (event, ctx) => {
    session = {
      session_id: ctx.sessionManager.getSessionId(),
      transcript_path: ctx.sessionManager.getSessionFile(),
    }
    hook("session-start", { ...session, source: event.reason })
    void saveWindow(ctx)
    // 新开、切换、分叉都会重发 session_start：标题跟着当前会话
    topic = firstTopic(ctx.sessionManager.getEntries())
    showTitle(ctx, ctx.sessionManager.getSessionName())
  })
  pi.on("model_select", async (_event, ctx) => saveWindow(ctx))
  pi.on("session_info_changed", async (event, ctx) =>
    showTitle(ctx, event.name)
  )
  pi.on("input", async (event, ctx) => {
    if (topic) return
    topic = topicOf(event.text)
    showTitle(ctx, ctx.sessionManager.getSessionName())
  })
  pi.on("agent_start", async () => {
    reply = undefined
    hook("turn-start", session)
  })
  pi.on("agent_end", async (event) => {
    reply = lastReply(event.messages) ?? reply
  })
  // agent_end 之后 Pi 仍可能重试或续跑，只在 settled 时视为结束
  pi.on("agent_settled", async () => {
    hook("turn-end", { ...session, last_assistant_message: reply })
  })
  pi.on("ui_prompt_start", async (event) => {
    hook("attention", {
      ...session,
      message: `Pi: ${clean(event.title ?? "") || "Waiting for input"}`,
    })
  })
}
