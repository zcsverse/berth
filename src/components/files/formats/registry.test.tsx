import { describe, expect, it } from "vitest"
import { FILE_VIEWER_KINDS } from "./registry"

describe("FileViewerHost registry", () => {
  it("covers every FileViewerKind exactly once", () => {
    expect([...FILE_VIEWER_KINDS].sort()).toEqual(
      [
        "html",
        "image",
        "markdown",
        "notebook",
        "office",
        "pdf",
        "plugin",
        "text",
      ].sort()
    )
  })
})
