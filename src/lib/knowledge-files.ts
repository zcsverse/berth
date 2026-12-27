/**
 * 知识库原件链接（ADR-003）：`berth://file/<node_id>/<资料目录内相对路径>[#page=N]`。
 * 原件归所在设备的资料目录，Hub 上有一份；链接只记设备和相对路径。
 */
import { listDevices, localDevice, pullDeviceFile } from "@/lib/devices"
import { parseMeshNodeId } from "@/lib/hub-device-projects"
import { getTransport } from "@/lib/transport"

export interface KnowledgeFileRef {
  nodeId: string
  /** 资料目录内的相对路径（`/` 分隔）。 */
  path: string
  page: number | null
}

const KNOWLEDGE_FILE_URI =
  /^berth:\/\/file\/([^/#?]+)\/([^#?]+)(?:#page=(\d+))?$/i

export function parseKnowledgeFileUri(uri: string): KnowledgeFileRef | null {
  const match = uri.trim().match(KNOWLEDGE_FILE_URI)
  if (!match) return null
  let path: string
  try {
    path = match[2].split("/").map(decodeURIComponent).join("/")
  } catch {
    return null
  }
  // 只认资料目录之内的相对路径，越界由原件所在设备再拒一次。
  if (path.split("/").some((part) => part === ".." || part === "")) return null
  const page = match[3] ? Number.parseInt(match[3], 10) : null
  return { nodeId: match[1], path, page: page && page > 0 ? page : null }
}

/** 正文里第一个原件链接（Markdown 链接或裸链接），没有返回 `null`。 */
export function findKnowledgeFileUri(markdown: string): string | null {
  return markdown.match(/berth:\/\/file\/[^\s)>\]]+/i)?.[0] ?? null
}

/** 引用的本机原件没传到 Hub 的文章：文章 id → 原因。旧版设备没有这个命令，当作没有。 */
export async function knowledgeFileProblems(): Promise<Record<string, string>> {
  return getTransport()
    .call<Record<string, string>>("knowledge_file_problems")
    .catch(() => ({}))
}

/** 原件所在设备不在本机设备列表里（未入同一组网或尚未同步）。 */
export class KnowledgeFileDeviceUnknown extends Error {}

/**
 * 取原件的本机路径：本机的直接拼出，其他设备的从 Hub 取；Hub 上没有（旧版、还没传、太大）再到那台设备上拉。
 * 被取消返回 `null`；`onPulling` 在开始取时给出从哪取与取消函数。
 */
export async function resolveKnowledgeFile(
  ref: KnowledgeFileRef,
  onPulling: (deviceName: string, cancel: () => void) => void
): Promise<string | null> {
  const local = await localDevice()
  if (local.nodeId && local.nodeId === ref.nodeId && local.knowledgeFiles) {
    return `${local.knowledgeFiles.replace(/[\\/]+$/, "")}/${ref.path}`
  }
  let cancelled = false
  let hubError: unknown = null
  try {
    const fetched = await Promise.race([
      getTransport().call<string | null>("knowledge_file_fetch", {
        nodeId: ref.nodeId,
        path: ref.path,
      }),
      // 取消只是不等了：后台照常取完放进缓存，下次点开就有。
      new Promise<null>((resolve) =>
        onPulling("Hub", () => {
          cancelled = true
          resolve(null)
        })
      ),
    ])
    if (fetched) return fetched
  } catch (error) {
    hubError = error
  }
  if (cancelled) return null
  const device = (await listDevices()).find(
    (item) => parseMeshNodeId(item.target) === ref.nodeId
  )
  if (!device) throw hubError ?? new KnowledgeFileDeviceUnknown(ref.nodeId)
  try {
    return await pullDeviceFile(device.id, ref.path, (cancel) =>
      onPulling(device.name, cancel)
    )
  } catch (error) {
    throw hubError ?? error
  }
}
