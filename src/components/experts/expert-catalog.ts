"use client"

import { useCallback, useEffect } from "react"
import { create } from "zustand"
import {
  saveExpertRuntime,
  type ExpertRuntimeConfig,
} from "@/lib/agent/berth-group"
import { toErrorMessage } from "@/lib/app-error"
import { runtimeBridgeOperation } from "@/lib/runtime-bridge"

/** `experts/<id>.json` 的字段，与宿主读专家（`berth-plugin-api` agent.rs）一致。 */
export interface Expert {
  name: string
  prompt: string
  skills: string[]
  mcp: string[]
  plugins: string[]
  /** 界面图标，宿主不解释（见 `expert-avatar.tsx`）。 */
  avatar?: unknown
}

/** 宿主校验出的不合规引用（`experts::issues`），`code` 对应 `issues.*` 文案。 */
export interface AssetIssue {
  kind: string
  id: string
  code:
    | "no-name"
    | "invalid-id"
    | "missing"
    | "escapes"
    | "reserved-key"
    | "invalid-key"
    | "not-array"
    | "bad-mcp"
}

export interface ExpertEntry {
  id: string
  expert: Expert
  /** `prompts/<prompt>.md` 的正文；没有提示词文件时为 null */
  promptText: string | null
  modified: number | null
  error: string | null
  issues: AssetIssue[]
}

/** 本机装着的一项能力。 */
export interface Asset {
  id: string
  description: string | null
  /** 它自己写的版本；很多没写，只能看修改时间。 */
  version: string | null
  modified: number | null
}

/** `0.44.0` 与 `v0.44.0` 写成一样；程序报的可能带名字，原样显示。 */
export const versionLabel = (version: string) =>
  /^\d/.test(version) ? `v${version}` : version

export interface Catalog {
  home: string
  experts: ExpertEntry[]
  skills: Asset[]
  mcp: Asset[]
  plugins: Asset[]
  /** 目录里有但 id 不合规的资产：启动会被拒，不能勾选 */
  invalid: Record<AssetKind, string[]>
}

export type AssetKind = "skills" | "mcp" | "plugins"

export async function call<T>(
  method: string,
  params: Record<string, unknown> = {},
  device = 0
) {
  const response = await runtimeBridgeOperation<T>({ method, params, device })
  if (!response.ok) throw new Error(response.error.message)
  return response.result
}

/** 一台设备的专家目录。 */
interface DeviceCatalog {
  catalog: Catalog | null
  loading: boolean
  error: string | null
}

const EMPTY_CATALOG: DeviceCatalog = {
  catalog: null,
  loading: false,
  error: null,
}

/**
 * 专家目录（`expert.catalog`，来自那台设备的 `$BERTH_HOME/experts/` 与资产目录），设备 id → 目录（本机为 0）。
 * 对方项目的群组用对方的专家；侧栏专家页编辑的是本机的。
 * 首次使用、本页新建 / 保存 / 删除后、从 Hub 更新后重读；在别处（文件、CLI）改了本机专家要等下次重读。
 */
export const useExpertCatalog = create<{
  byDevice: Record<number, DeviceCatalog>
  reload: (device: number) => Promise<void>
}>((set) => ({
  byDevice: {},
  reload: async (device) => {
    const update = (patch: Partial<DeviceCatalog>) =>
      set((state) => ({
        byDevice: {
          ...state.byDevice,
          [device]: {
            ...(state.byDevice[device] ?? EMPTY_CATALOG),
            ...patch,
          },
        },
      }))
    update({ loading: true, error: null })
    try {
      update({
        catalog: await call<Catalog>("expert.catalog", {}, device),
        loading: false,
      })
    } catch (cause) {
      update({ error: toErrorMessage(cause), loading: false })
    }
  },
}))

/** 这台设备的专家目录（本机为 0，对方项目用 `deviceOf(folderId)`）；还没读过时读一次。 */
export function useExperts(device: number) {
  const state = useExpertCatalog(
    (store) => store.byDevice[device] ?? EMPTY_CATALOG
  )
  const reloadOn = useExpertCatalog((store) => store.reload)
  const reload = useCallback(() => reloadOn(device), [reloadOn, device])
  useEffect(() => {
    const store = useExpertCatalog.getState()
    const current = store.byDevice[device]
    if (!current?.catalog && !current?.loading) void store.reload(device)
  }, [device])
  return { ...state, reload }
}

/** 新建专家（id 即文件名，名字先同 id）；成功返回 id。 */
export async function createExpert(id: string) {
  await call("expert.create", { id, name: id })
  await useExpertCatalog.getState().reload(0)
  return id
}

/** 复制一份：提示词、能力、图标与所有设备共用的运行设置；记忆不带。返回新 id。 */
export async function duplicateExpert(
  entry: ExpertEntry,
  runtime: ExpertRuntimeConfig | null
) {
  const taken = new Set(
    useExpertCatalog
      .getState()
      .byDevice[0]?.catalog?.experts.map((item) => item.id)
  )
  let id = `${entry.id}-copy`
  for (let n = 2; taken.has(id); n += 1) id = `${entry.id}-copy-${n}`
  const name = `${entry.expert.name || entry.id} ${id.slice(entry.id.length + 1)}`
  await call("expert.create", { id, name })
  await call("expert.save", {
    id,
    expert: { ...entry.expert, name, prompt: id },
    promptText: entry.promptText ?? "",
    modified: null,
  })
  // 运行设置里写着原专家的 id：重存一遍，由宿主换成新的
  if (runtime) {
    const saved = await saveExpertRuntime({
      ...runtime,
      expert: id,
      scope: "global",
    })
    if (!saved.ok) throw new Error(saved.error.message)
  }
  await useExpertCatalog.getState().reload(0)
  return id
}
