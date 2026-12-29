import {
  GROUP_USER,
  type DeliveryState,
  type GroupEvent,
} from "@/lib/agent/berth-group"

/** 专家的状态点：要你处理，或正在干活；空闲不显示。 */
export type MemberStatus = "attention" | "working"

/**
 * 委托的状态：送达状态 + 有没有结果（结果的 `reply_to` 指向它）；不另存。
 * `superseded`：已投进去但没有单独的结果，它之后发给同一成员的消息已回复（一轮里一起处理了）。
 */
export type Progress =
  | DeliveryState
  | "working"
  | "done"
  | "interrupted"
  | "superseded"

/** 委托 seq → 状态与结果 seq（已完成时）。 */
export type ProgressOf = (
  seq: number
) => { state: Progress; result?: number } | null

export function delegationProgress(
  events: readonly GroupEvent[],
  delivery: Readonly<Record<string, DeliveryState>>
): ProgressOf {
  const eventBySeq = new Map(events.map((event) => [event.seq, event]))
  // 委托 seq → 回答它的结果 seq。
  const results = new Map(
    events
      .filter(
        (event) => event.source === "transcript" && event.reply_to != null
      )
      .map((event) => [event.reply_to!, event.seq])
  )
  return (seq) => {
    const result = results.get(seq)
    if (result != null) return { state: "done", result }
    const state = delivery[String(seq)]
    if (state !== "delivered") return state ? { state } : null
    const to = eventBySeq.get(seq)?.to
    // 已投进去、没出结果它就离群了（终端关闭 / Agent 退出）：这一轮不会再有结果。
    const left = events.some(
      (event) => event.seq > seq && event.kind === "left" && event.author === to
    )
    if (left) return { state: "interrupted" }
    const later = events.some(
      (event) =>
        event.source === "transcript" &&
        event.author === to &&
        event.reply_to != null &&
        event.reply_to > seq
    )
    if (later) return { state: "superseded" }
    // 旧账本的汇报没有 reply_to：收件人之后汇报过就只显示「已送达」。
    const legacy = events.some(
      (event) =>
        event.seq > seq &&
        event.source === "transcript" &&
        event.reply_to == null &&
        event.author === to
    )
    return { state: legacy ? "delivered" : "working" }
  }
}

/**
 * 用户发的每条消息 → 收件人，键是要显示的那条的 seq。
 * 一次发给多人时账本里每人一条，幂等键是 `<批次>:<收件人>`；同一批只留第一条，收件人合在一起。
 */
export function userMessageBatches(events: readonly GroupEvent[]) {
  const recipients = new Map<number, string[]>()
  const firstOf = new Map<string, number>()
  for (const event of events) {
    if (event.kind !== "message" || event.author !== GROUP_USER) continue
    const key = event.idempotency_key
    const batch =
      event.to && key?.endsWith(`:${event.to}`)
        ? key.slice(0, -event.to.length - 1)
        : null
    const first = batch === null ? undefined : firstOf.get(batch)
    if (first !== undefined) {
      recipients.get(first)?.push(event.to as string)
      continue
    }
    if (batch !== null) firstOf.set(batch, event.seq)
    recipients.set(event.seq, event.to ? [event.to] : [])
  }
  return recipients
}
