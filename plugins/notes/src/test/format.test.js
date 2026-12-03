import { describe, expect, it } from "vitest"
import { paperPage, parseNote, serializeNote } from "../format.js"

describe(".note.md", () => {
  it("opens plain markdown as text plus one blank lined page", () => {
    const note = parseNote("# 第三章\n\n要点")
    expect(note.text).toBe("# 第三章\n\n要点")
    expect(note.pages).toEqual([paperPage("lined")])
  })

  it("round-trips text and strokes, rounding points", () => {
    const page = paperPage("grid")
    page.strokes.push({
      tool: "pen",
      color: "#111827",
      width: 1.2,
      points: [10.123, 20.987, 0.4567],
    })
    const content = serializeNote({
      text: "# 标题\n\n转写的文字",
      pages: [page],
    })
    const back = parseNote(content)
    expect(back.text).toBe("# 标题\n\n转写的文字")
    expect(back.pages[0].bg).toEqual({ kind: "paper", style: "grid" })
    expect(back.pages[0].strokes[0].points).toEqual([10.1, 21, 0.46])
    // 再存一次不会叠出第二个数据块
    expect(serializeNote(back).match(/```berth-note/g)).toHaveLength(1)
  })

  it("keeps an agent's edit to the text area", () => {
    const content = serializeNote({ text: "", pages: [paperPage()] })
    const edited = `# 识别结果\n\n牛顿第二定律 F = ma\n\n${content}`
    expect(parseNote(edited).text).toBe("# 识别结果\n\n牛顿第二定律 F = ma")
    expect(parseNote(content).text).toBe("")
  })
})
