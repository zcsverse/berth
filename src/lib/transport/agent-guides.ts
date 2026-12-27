import { getTransport } from "@/lib/transport"

/** Berth 给 Agent 的一份说明，用户能补充或换掉。 */
export interface AgentGuide {
  id: string
  /** 每次会话都带的要求；用到才读的主题；MCP 工具的说明。 */
  kind: "rules" | "topic" | "tool"
  /** 默认文字；用户自己加的主题为空。 */
  default: string
  /** 用户写的，没有时为空。工具的换掉默认，其余的附在默认后面。 */
  text: string
}

export function listAgentGuides() {
  return getTransport().call<AgentGuide[]>("list_agent_guides")
}

/** `text` 为空就是恢复默认；`previous` 是开始改时看到的内容，别处改过就报错。 */
export function saveAgentGuide(id: string, text: string, previous: string) {
  return getTransport().call<void>("save_agent_guide", { id, text, previous })
}
