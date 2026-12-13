import { beforeEach, describe, expect, it, vi } from "vitest"

const mockPublishProvider = vi.fn()
const mockApplyProvider = vi.fn()
const mockDeleteProvider = vi.fn()

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>()
  return {
    ...actual,
    hubSyncPublishProvider: (...args: unknown[]) =>
      mockPublishProvider(...args),
    hubSyncApplyProvider: (...args: unknown[]) => mockApplyProvider(...args),
    hubSyncDeleteProvider: (...args: unknown[]) => mockDeleteProvider(...args),
  }
})

import type { SharedProviderMeta, SyncItemHeader } from "@/lib/transport"
import {
  applySharedProvider,
  buildSharedProviderSummaries,
  deleteSharedProvider,
  normalizeProviderModels,
  publishSharedProvider,
} from "./hub-providers"

function makeProviderHeader(
  id: string,
  meta: SharedProviderMeta,
  overrides?: Partial<SyncItemHeader<SharedProviderMeta>>
): SyncItemHeader<SharedProviderMeta> {
  return {
    kind: "provider",
    id,
    revision: 1,
    seq: 1,
    meta,
    updated_at: meta.updatedAt,
    updated_by: "node-a",
    deleted: false,
    ...overrides,
  }
}

describe("hub-providers", () => {
  beforeEach(() => {
    mockPublishProvider.mockReset()
    mockApplyProvider.mockReset()
    mockDeleteProvider.mockReset()
  })

  it("构建轻量服务商列表：过滤墓碑、启用优先且不包含任何密钥字段", () => {
    expect(normalizeProviderModels([" gpt-4.1 ", "gpt-4.1", ""])).toEqual([
      "gpt-4.1",
    ])

    const headers = [
      makeProviderHeader("provider_disabled", {
        name: "Backup",
        providerType: "custom",
        baseUrl: "https://backup.example.com/v1",
        models: ["m1"],
        enabled: false,
        updatedAt: 5000,
      }),
      makeProviderHeader("provider_openai", {
        name: "OpenAI",
        providerType: "openai",
        baseUrl: "https://api.openai.com/v1",
        models: ["gpt-4.1", "o3"],
        enabled: true,
        updatedAt: 2000,
      }),
      makeProviderHeader(
        "provider_deleted",
        {
          name: "Removed",
          providerType: "anthropic",
          models: [],
          enabled: true,
          updatedAt: 9000,
        },
        { deleted: true }
      ),
    ]

    const list = buildSharedProviderSummaries(headers)
    expect(list.map((p) => p.id)).toEqual([
      "provider_openai",
      "provider_disabled",
    ])
    expect(list[0].baseUrl).toBe("https://api.openai.com/v1")
    expect(list[0].models).toEqual(["gpt-4.1", "o3"])
  })

  it("发布、按需解密应用、透传冲突并拒绝空口令", async () => {
    await expect(
      publishSharedProvider({ providerId: 1, passphrase: "   " })
    ).rejects.toThrow("共享同步口令不能为空")

    await expect(
      publishSharedProvider({
        providerId: 7,
        passphrase: "mesh-sync-passphrase",
        sharedId: "provider_openai",
      })
    ).rejects.toThrow("更新已有共享服务商时必须显式提供 baseRev")

    mockPublishProvider.mockResolvedValueOnce({
      status: "conflict",
      conflict: {
        current_rev: 3,
        current_meta: {
          name: "OpenAI",
          providerType: "openai",
          models: [],
          enabled: true,
          updatedAt: 3000,
        },
        deleted: false,
      },
    })
    const conflict = await publishSharedProvider({
      providerId: 7,
      passphrase: "mesh-sync-passphrase",
      sharedId: "provider_openai",
      baseRev: 1,
      providerType: "openai",
      models: ["gpt-4.1", "gpt-4.1"],
      enabled: true,
    })
    expect(conflict.status).toBe("conflict")
    expect(mockPublishProvider).toHaveBeenCalledWith({
      providerId: 7,
      passphrase: "mesh-sync-passphrase",
      sharedId: "provider_openai",
      baseRev: 1,
      providerType: "openai",
      models: ["gpt-4.1"],
      enabled: true,
    })

    mockApplyProvider.mockResolvedValueOnce({
      localProviderId: 9,
      sharedId: "provider_openai",
      name: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      fromCache: true,
      notModified: true,
    })
    const applied = await applySharedProvider({
      id: "provider_openai",
      passphrase: "mesh-sync-passphrase",
      localProviderId: 9,
    })
    expect(applied.localProviderId).toBe(9)
    expect(applied.notModified).toBe(true)
    expect(mockApplyProvider).toHaveBeenCalledWith({
      id: "provider_openai",
      passphrase: "mesh-sync-passphrase",
      localProviderId: 9,
    })

    mockDeleteProvider.mockResolvedValueOnce({
      status: "applied",
      header: makeProviderHeader(
        "provider_openai",
        {
          name: "OpenAI",
          providerType: "openai",
          models: [],
          enabled: true,
          updatedAt: 3000,
        },
        { revision: 4, deleted: true }
      ),
    })
    const deleted = await deleteSharedProvider({
      id: "provider_openai",
      baseRev: 3,
    })
    expect(deleted.status).toBe("applied")
    expect(mockDeleteProvider).toHaveBeenCalledWith("provider_openai", 3)
  })
})
