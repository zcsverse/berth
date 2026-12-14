import { describe, expect, it } from "vitest"
import { parseKnowledgeFileUri } from "./knowledge-files"

describe("parseKnowledgeFileUri", () => {
  it("解析设备、相对路径与页码", () => {
    expect(
      parseKnowledgeFileUri(
        "berth://file/abc123/%E8%AE%BA%E6%96%87/a%20b.pdf#page=3"
      )
    ).toEqual({ nodeId: "abc123", path: "论文/a b.pdf", page: 3 })
    expect(parseKnowledgeFileUri("berth://file/abc/x.md")).toEqual({
      nodeId: "abc",
      path: "x.md",
      page: null,
    })
  })

  it("拒绝越界路径和其他链接", () => {
    expect(parseKnowledgeFileUri("berth://file/abc/../secret")).toBeNull()
    expect(parseKnowledgeFileUri("berth://file/abc//x")).toBeNull()
    expect(parseKnowledgeFileUri("berth://path/x.md")).toBeNull()
    expect(parseKnowledgeFileUri("https://example.com/x.pdf")).toBeNull()
  })
})
