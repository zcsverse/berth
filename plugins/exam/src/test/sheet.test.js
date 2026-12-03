import { describe, expect, it } from "vitest"
import {
  buildSheet,
  grade,
  isSubmitted,
  readAnswers,
  setAnswer,
  submitSheet,
} from "../../ui/sheet.js"

const paper = {
  id: "cet4-test",
  title: "测试卷",
  sections: [
    {
      title: "Part I Writing",
      groups: [
        { questions: [{ number: 0, label: "作文", reference: "范文" }] },
      ],
    },
    {
      title: "Part II Listening",
      groups: [
        {
          questions: [
            { number: 1, options: ["A", "B"], answer: "B" },
            {
              number: 2,
              options: ["A", "B"],
              answer: "A",
              explanation: "选 A 的理由",
            },
          ],
        },
      ],
    },
  ],
}

describe("answers.md", () => {
  it("sets and reads answers row by row, keeping the user's own writing", () => {
    let md = buildSheet(paper)
    md = md.replace(
      "**作文**：在下面写，或直接写在卷面上。",
      "**作文**：My essay."
    )
    md = setAnswer(md, 1, "B")
    md = setAnswer(md, 2, "B")
    md = setAnswer(md, 2, "")
    expect(readAnswers(md)).toEqual({ 1: "B" })
    expect(md).toContain("My essay.")
    expect(isSubmitted(md)).toBe(false)
  })

  it("grades on submit and rewrites the explanation section on resubmit", () => {
    let md = setAnswer(buildSheet(paper), 1, "B")
    expect(grade(paper, readAnswers(md))).toMatchObject({
      total: 2,
      correct: 1,
    })
    md = submitSheet(md, paper, "2026-12-02")
    expect(isSubmitted(md)).toBe(true)
    expect(md).toContain("状态：已交卷（2026-12-02，选择题 1/2）")
    expect(md).toContain("| 1 | B | B | ✓ |")
    expect(md).toContain("| 2 |  | A | ✗ |")
    expect(md).toContain("第 2 题：你选 （未作答），答案 A\n\n选 A 的理由")
    expect(md).toContain("### 作文参考\n\n范文")

    md = submitSheet(setAnswer(md, 2, "A"), paper, "2026-12-03")
    expect(md).toContain("选择题 2/2")
    expect(md).toContain("| 2 | A | A | ✓ |")
    expect(md.match(/## 错题解析/g)).toHaveLength(1)
    expect(md).toContain("全对。")
  })
})
