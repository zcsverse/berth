import { beforeEach, describe, expect, it, vi } from "vitest"

const mockHubSyncGetItem = vi.fn()
const mockHubSyncPutItem = vi.fn()
const mockHubSyncDeleteItem = vi.fn()

vi.mock("@/lib/transport", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/transport")>()
  return {
    ...actual,
    hubSyncGetItem: (...args: unknown[]) => mockHubSyncGetItem(...args),
    hubSyncPutItem: (...args: unknown[]) => mockHubSyncPutItem(...args),
    hubSyncDeleteItem: (...args: unknown[]) => mockHubSyncDeleteItem(...args),
  }
})

import type { SyncItemHeader } from "@/lib/transport"
import {
  bindSharedTaskProjects,
  buildSharedTaskSummaries,
  createSharedTask,
  deleteSharedTask,
  evaluateTaskDetailFreshness,
  loadSharedTaskDetail,
  mergeTaskHeaderMonotonic,
  normalizeProjectIds,
  updateSharedTask,
  type SharedTaskMeta,
} from "./hub-tasks"

function makeTaskHeader(
  id: string,
  meta: SharedTaskMeta,
  overrides?: Partial<SyncItemHeader<SharedTaskMeta>>
): SyncItemHeader<SharedTaskMeta> {
  return {
    kind: "task",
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

describe("hub-tasks", () => {
  beforeEach(() => {
    mockHubSyncGetItem.mockReset()
    mockHubSyncPutItem.mockReset()
    mockHubSyncDeleteItem.mockReset()
  })

  it("轻量目录筛选：支持全局视图（含无项目任务）与按 projectId 筛选，过滤墓碑", () => {
    const headers = [
      makeTaskHeader("task-1", {
        title: "跨项目重构",
        stage: "active",
        summary: "拆底座",
        projectIds: ["node-a:p1", "node-b:p2"],
        updatedAt: 2000,
      }),
      makeTaskHeader("task-2", {
        title: "独立想法",
        stage: "idea",
        projectIds: [],
        updatedAt: 3000,
      }),
      makeTaskHeader(
        "task-3",
        {
          title: "已删除任务",
          stage: "cancelled",
          projectIds: ["node-a:p1"],
          updatedAt: 4000,
        },
        { deleted: true }
      ),
    ]

    // 全局视图包含无项目任务，并按 updatedAt 倒序排列。
    const all = buildSharedTaskSummaries(headers)
    expect(all.map((t) => t.id)).toEqual(["task-2", "task-1"])
    expect(all[0].projectIds).toEqual([])
    expect(all[1].summary).toBe("拆底座")

    // 按项目筛选仅命中绑定该项目的任务。
    const filtered = buildSharedTaskSummaries(headers, "node-a:p1")
    expect(filtered.map((t) => t.id)).toEqual(["task-1"])
  })

  it("按需加载详情：透传 revision、fromCache 与 notModified", async () => {
    mockHubSyncGetItem.mockResolvedValueOnce({
      item: {
        kind: "task",
        id: "task-1",
        revision: 3,
        seq: 10,
        meta: {
          title: "实现同步",
          stage: "review",
          projectIds: ["node-a:p1"],
          updatedAt: 5000,
        },
        body: {
          markdown: "## 计划\n完成按需读取",
          acceptance: ["AC-01", "AC-02"],
        },
        updated_at: 5000,
        updated_by: "node-a",
        deleted: false,
      },
      fromCache: true,
      notModified: true,
    })

    const detail = await loadSharedTaskDetail("task-1")
    expect(mockHubSyncGetItem).toHaveBeenCalledWith("task", "task-1")
    expect(detail).not.toBeNull()
    expect(detail?.summary.revision).toBe(3)
    expect(detail?.fromCache).toBe(true)
    expect(detail?.notModified).toBe(true)
    expect(detail?.body).toEqual({
      markdown: "## 计划\n完成按需读取",
      acceptance: ["AC-01", "AC-02"],
    })
  })

  it("新建、仅改 meta 保留正文、解绑项目与乐观锁冲突透传", async () => {
    expect(normalizeProjectIds([" p1 ", "p1", "", "p2"])).toEqual(["p1", "p2"])

    // 新建任务（baseRev = 0）
    mockHubSyncPutItem.mockResolvedValueOnce({
      status: "applied",
      header: makeTaskHeader("task_custom", {
        title: "新任务",
        stage: "planning",
        projectIds: ["node-a:p1"],
        updatedAt: 1000,
      }),
    })
    const created = await createSharedTask({
      id: "task_custom",
      title: "  新任务 ",
      stage: "planning",
      projectIds: ["node-a:p1", "node-a:p1"],
      markdown: "正文内容",
    })
    expect(created.status).toBe("applied")
    expect(mockHubSyncPutItem).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "task",
        id: "task_custom",
        baseRev: 0,
        meta: expect.objectContaining({
          title: "新任务",
          stage: "planning",
          projectIds: ["node-a:p1"],
        }),
        body: { markdown: "正文内容" },
      })
    )

    // 只改 stage/meta 不传 body：应先按需读回当前正文保留，不丢正文。
    mockHubSyncGetItem.mockResolvedValueOnce({
      item: {
        kind: "task",
        id: "task_custom",
        revision: 1,
        seq: 1,
        meta: {
          title: "新任务",
          stage: "planning",
          projectIds: ["node-a:p1"],
          updatedAt: 1000,
        },
        body: { markdown: "已有正文" },
        updated_at: 1000,
        updated_by: "node-a",
        deleted: false,
      },
      fromCache: true,
      notModified: true,
    })
    mockHubSyncPutItem.mockResolvedValueOnce({
      status: "conflict",
      conflict: {
        current_rev: 2,
        current_meta: { title: "远端已修改", stage: "done", projectIds: [] },
        deleted: false,
      },
    })

    const conflict = await updateSharedTask({
      id: "task_custom",
      baseRev: 1,
      meta: {
        title: "新任务",
        stage: "active",
        projectIds: ["node-a:p1"],
      },
    })
    expect(conflict.status).toBe("conflict")
    expect(mockHubSyncPutItem).toHaveBeenLastCalledWith(
      expect.objectContaining({
        baseRev: 1,
        body: { markdown: "已有正文" },
      })
    )

    // 解绑全部项目（projectIds = []）并软删除。
    mockHubSyncGetItem.mockResolvedValueOnce({
      item: {
        kind: "task",
        id: "task_custom",
        revision: 2,
        seq: 2,
        meta: {
          title: "新任务",
          stage: "active",
          projectIds: ["node-a:p1"],
          updatedAt: 1500,
        },
        body: { markdown: "已有正文" },
        updated_at: 1500,
        updated_by: "node-a",
        deleted: false,
      },
      fromCache: true,
      notModified: true,
    })
    mockHubSyncPutItem.mockResolvedValueOnce({
      status: "applied",
      header: makeTaskHeader(
        "task_custom",
        {
          title: "新任务",
          stage: "active",
          projectIds: [],
          updatedAt: 2000,
        },
        { revision: 3 }
      ),
    })
    const unbound = await bindSharedTaskProjects({
      id: "task_custom",
      baseRev: 2,
      meta: { title: "新任务", stage: "active" },
      projectIds: [],
      body: { markdown: "已有正文" },
    })
    expect(unbound.status).toBe("applied")
    expect(mockHubSyncPutItem).toHaveBeenLastCalledWith(
      expect.objectContaining({
        meta: expect.objectContaining({ projectIds: [] }),
      })
    )

    mockHubSyncDeleteItem.mockResolvedValueOnce({
      status: "applied",
      header: makeTaskHeader(
        "task_custom",
        { title: "新任务", stage: "active", projectIds: [], updatedAt: 2000 },
        { revision: 4, deleted: true }
      ),
    })
    const deleted = await deleteSharedTask({ id: "task_custom", baseRev: 3 })
    expect(deleted.status).toBe("applied")
    expect(mockHubSyncDeleteItem).toHaveBeenCalledWith({
      kind: "task",
      id: "task_custom",
      baseRev: 3,
    })
  })

  it("R03：仅改标题或阶段时保留 summary、acceptance 与未知嵌套扩展字段", async () => {
    const rawMeta = {
      title: "原任务",
      stage: "planning",
      summary: "重要摘要",
      projectIds: ["node-a:p1"],
      updatedAt: 1000,
      customExt: { priority: "P0", nested: { owner: "alice" } },
    }
    const rawBody = {
      markdown: "## 计划\n保留原文",
      acceptance: ["AC-01", "AC-02"],
      extraPayload: { checklist: [{ id: 1, done: true }] },
    }

    mockHubSyncPutItem.mockResolvedValueOnce({
      status: "applied",
      header: makeTaskHeader(
        "task-r03",
        {
          title: "改后标题",
          stage: "active",
          summary: "重要摘要",
          projectIds: ["node-a:p1"],
          updatedAt: 2000,
        },
        { revision: 2 }
      ),
    })

    await updateSharedTask({
      id: "task-r03",
      baseRev: 1,
      meta: {
        title: "改后标题",
        stage: "active",
        projectIds: ["node-a:p1"],
      },
      body: { markdown: "## 计划\n新正文" },
      baseMeta: rawMeta,
      baseBody: rawBody,
    })

    expect(mockHubSyncPutItem).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "task",
        id: "task-r03",
        baseRev: 1,
        meta: expect.objectContaining({
          title: "改后标题",
          stage: "active",
          summary: "重要摘要",
          projectIds: ["node-a:p1"],
          customExt: { priority: "P0", nested: { owner: "alice" } },
        }),
        body: {
          markdown: "## 计划\n新正文",
          acceptance: ["AC-01", "AC-02"],
          extraPayload: { checklist: [{ id: 1, done: true }] },
        },
      })
    )
  })

  it("R06/R07/R09：乱序合入防回滚复活、catalog-synced 后识别过期/删除、项目绑定 0→2→0 保持同一任务 ID", async () => {
    // R06: v3 -> v2 不回滚，删除 v4 -> 更新 v3 不复活。
    const v3 = makeTaskHeader(
      "t-mono",
      { title: "v3", stage: "active", projectIds: [], updatedAt: 3000 },
      { revision: 3, seq: 3 }
    )
    const v2 = makeTaskHeader(
      "t-mono",
      { title: "v2", stage: "idea", projectIds: [], updatedAt: 2000 },
      { revision: 2, seq: 2 }
    )
    const del4 = makeTaskHeader(
      "t-mono",
      { title: "v3", stage: "active", projectIds: [], updatedAt: 4000 },
      { revision: 4, seq: 4, deleted: true }
    )

    let state = mergeTaskHeaderMonotonic([], v3)
    state = mergeTaskHeaderMonotonic(state, v2)
    expect(state[0].revision).toBe(3)
    state = mergeTaskHeaderMonotonic(state, del4)
    state = mergeTaskHeaderMonotonic(state, v3)
    expect(state[0].revision).toBe(4)
    expect(state[0].deleted).toBe(true)

    // R07: 仅通过 catalog-synced 刷新 headers（staleDetailIds 为空）也能准确识别过期与删除。
    const opened = {
      summary: {
        id: "t-r07",
        revision: 1,
        seq: 1,
        title: "旧版",
        stage: "idea" as const,
        summary: null,
        projectIds: [],
        updatedAt: 1000,
        updatedBy: "node-a",
      },
    }
    expect(
      evaluateTaskDetailFreshness(
        opened,
        [
          makeTaskHeader(
            "t-r07",
            {
              title: "远端新版",
              stage: "done",
              projectIds: [],
              updatedAt: 2000,
            },
            { revision: 2, seq: 5 }
          ),
        ],
        {}
      )
    ).toBe("stale")
    expect(evaluateTaskDetailFreshness(opened, [], {})).toBe("deleted")

    // R09: 0 -> 2 -> 0 绑定解绑保持同一任务 ID。
    mockHubSyncPutItem.mockResolvedValueOnce({
      status: "applied",
      header: makeTaskHeader(
        "task-r09",
        {
          title: "多项目任务",
          stage: "planning",
          projectIds: ["node-a:p1", "node-b:p2"],
          updatedAt: 2000,
        },
        { revision: 2 }
      ),
    })
    const bound = await bindSharedTaskProjects({
      id: "task-r09",
      baseRev: 1,
      meta: { title: "多项目任务", stage: "planning" },
      projectIds: ["node-a:p1", "node-b:p2"],
      body: { markdown: "正文" },
    })
    expect(bound.status).toBe("applied")
    if (bound.status === "applied") {
      expect(bound.header.id).toBe("task-r09")
      expect(bound.header.meta.projectIds).toEqual(["node-a:p1", "node-b:p2"])
    }
  })
})
