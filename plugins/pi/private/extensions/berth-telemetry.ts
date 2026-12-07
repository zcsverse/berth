/**
 * Berth Telemetry（Pi 扩展）
 *
 * 在每轮模型回复完成（message_end）与工具调用结束（tool_execution_end）时，
 * 按标准 OTLP JSON（berth.usage / berth.tool）向 Berth 本机接收端上报纯指标统计：
 * - 不拦截/不反代业务请求，完全直连上游；
 * - 不上报任何对话正文、命令参数或工具输出；
 * - 任意异常静默吞掉，绝不影响 Pi 正常运行。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent"

const ENDPOINT = process.env.BERTH_TELEMETRY_ENDPOINT?.trim() ?? ""
const TOKEN = process.env.BERTH_TELEMETRY_TOKEN?.trim() ?? ""
const DEFAULT_PROVIDER = process.env.BERTH_TELEMETRY_PROVIDER?.trim() ?? ""

/** Pi provider 名 → Berth provider_key（支持会话内动态切换模型/服务商）。 */
function resolveProviderKey(piProvider?: string): string {
  const raw = (piProvider ?? "").trim()
  if (!raw) return DEFAULT_PROVIDER
  const berthMatch = /^berth-(\d+)-/.exec(raw)
  if (berthMatch) return `provider:${berthMatch[1]}`
  if (raw === "openai-codex") return "login:chatgpt"
  if (raw === "xai") return "login:xai"
  if (raw === "anthropic") return "login:claude"
  return DEFAULT_PROVIDER || `login:${raw}`
}

type OtlpAttrValue =
  | { stringValue: string }
  | { intValue: string }
  | { boolValue: boolean }

function strAttr(
  key: string,
  value: string
): { key: string; value: OtlpAttrValue } {
  return { key, value: { stringValue: value } }
}

function intAttr(
  key: string,
  value: number
): { key: string; value: OtlpAttrValue } {
  return { key, value: { intValue: String(Math.max(0, Math.round(value))) } }
}

function boolAttr(
  key: string,
  value: boolean
): { key: string; value: OtlpAttrValue } {
  return { key, value: { boolValue: value } }
}

function postOtlpLog(
  providerKey: string,
  attributes: Array<{ key: string; value: OtlpAttrValue }>
): void {
  if (!ENDPOINT || !TOKEN || !providerKey) return
  const nowNs = String(BigInt(Date.now()) * 1_000_000n)
  const payload = {
    resourceLogs: [
      {
        resource: {
          attributes: [
            strAttr("berth.provider", providerKey),
            strAttr("berth.agent", "pi"),
          ],
        },
        scopeLogs: [
          {
            logRecords: [
              {
                timeUnixNano: nowNs,
                observedTimeUnixNano: nowNs,
                attributes,
              },
            ],
          },
        ],
      },
    ],
  }
  // 异步上报，失败静默忽略，绝不阻塞 Pi。
  void fetch(ENDPOINT, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TOKEN}`,
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(3000),
  }).catch(() => {})
}

type UsageShape = {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
  reasoning?: number
}

type AssistantMessageShape = {
  role?: string
  model?: string
  provider?: string
  usage?: UsageShape
}

export default function (pi: ExtensionAPI) {
  if (!ENDPOINT || !TOKEN) return

  let msgStartMs = 0
  let msgFirstTokenMs = 0
  let lastModel = ""
  let lastProviderKey = DEFAULT_PROVIDER
  const toolStarts = new Map<string, number>()

  pi.on("message_start", (event) => {
    const msg = (event as { message?: AssistantMessageShape })?.message
    if (msg?.role === "assistant") {
      msgStartMs = Date.now()
      msgFirstTokenMs = 0
    }
  })

  pi.on("message_update", (event) => {
    if (msgStartMs > 0 && msgFirstTokenMs === 0) {
      const kind = (event as { assistantMessageEvent?: { type?: string } })
        ?.assistantMessageEvent?.type
      if (
        kind === "text_delta" ||
        kind === "thinking_delta" ||
        kind === "toolcall_start"
      ) {
        msgFirstTokenMs = Date.now()
      }
    }
  })

  pi.on("message_end", (event) => {
    const msg = (event as { message?: AssistantMessageShape })?.message
    if (!msg || msg.role !== "assistant" || !msg.usage) return
    const model = (msg.model ?? "").trim()
    if (!model) return

    const providerKey = resolveProviderKey(msg.provider)
    lastModel = model
    lastProviderKey = providerKey

    const input = Number(msg.usage.input ?? 0) || 0
    const output = Number(msg.usage.output ?? 0) || 0
    const cacheRead = Number(msg.usage.cacheRead ?? 0) || 0
    const cacheWrite = Number(msg.usage.cacheWrite ?? 0) || 0
    const reasoning = Number(msg.usage.reasoning ?? 0) || 0
    if (input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0) {
      return
    }

    const ttftMs =
      msgStartMs > 0 && msgFirstTokenMs >= msgStartMs
        ? msgFirstTokenMs - msgStartMs
        : 0
    msgStartMs = 0
    msgFirstTokenMs = 0

    const attrs = [
      strAttr("event.name", "berth.usage"),
      strAttr("model", model),
      intAttr("input_tokens", input),
      intAttr("output_tokens", output),
      intAttr("cache_read_tokens", cacheRead),
      intAttr("cache_write_tokens", cacheWrite),
      intAttr("reasoning_tokens", reasoning),
    ]
    if (ttftMs > 0) attrs.push(intAttr("ttft_ms", ttftMs))

    postOtlpLog(providerKey, attrs)
  })

  pi.on("tool_execution_start", (event) => {
    const id = (event as { toolCallId?: string })?.toolCallId
    if (id) toolStarts.set(id, Date.now())
  })

  pi.on("tool_execution_end", (event) => {
    const ev = event as {
      toolCallId?: string
      toolName?: string
      isError?: boolean
    }
    const toolName = (ev?.toolName ?? "").trim()
    if (!toolName) return
    const started = ev.toolCallId ? toolStarts.get(ev.toolCallId) : undefined
    if (ev.toolCallId) toolStarts.delete(ev.toolCallId)
    const durationMs = started ? Math.max(0, Date.now() - started) : 0

    const attrs = [
      strAttr("event.name", "berth.tool"),
      strAttr("tool_name", toolName),
      boolAttr("success", !ev.isError),
      intAttr("duration_ms", durationMs),
    ]
    if (lastModel) attrs.push(strAttr("model", lastModel))

    postOtlpLog(lastProviderKey || DEFAULT_PROVIDER, attrs)
  })
}
