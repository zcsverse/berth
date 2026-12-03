// @ts-check
// 答题卡 answers.md：作答记录的唯一来源。页面、脚本、Agent 都读写这一份文件。
// 试卷格式见 usage.md。选择题一行一题 `| 题号 | 作答 | 答案 | 结果 |`，只按题号改那一行；用户写在其他地方的内容（作文、翻译、笔记）原样保留。

const STATUS = /^状态：.*$/m
const EXPLAIN_HEADING = "## 错题解析"

/**
 * 卷里的选择题（有选项的），按卷面顺序。
 * @param {any} paper 试卷 JSON
 * @returns {{ number: number, options: string[], answer: string, explanation: string }[]}
 */
export function choiceQuestions(paper) {
  return allQuestions(paper)
    .filter((q) => q.options?.length)
    .map((q) => ({
      number: q.number,
      options: q.options,
      answer: q.answer ?? "",
      explanation: q.explanation ?? "",
    }))
}

/**
 * @param {any} paper
 * @returns {any[]}
 */
export function allQuestions(paper) {
  return paper.sections.flatMap((/** @type {any} */ s) =>
    s.groups.flatMap((/** @type {any} */ g) => g.questions)
  )
}

/**
 * 新卷的空白答题卡。
 * @param {any} paper
 */
export function buildSheet(paper) {
  const lines = [`# ${paper.title}`, "", "状态：作答中", ""]
  for (const section of paper.sections) {
    lines.push(`## ${section.title}`, "")
    const questions = section.groups.flatMap(
      (/** @type {any} */ g) => g.questions
    )
    const choices = questions.filter(
      (/** @type {any} */ q) => q.options?.length
    )
    if (choices.length) {
      lines.push("| 题号 | 作答 | 答案 | 结果 |", "|---|---|---|---|")
      for (const q of choices) lines.push(`| ${q.number} |  |  |  |`)
    } else {
      // 作文、翻译：写在这里或写在卷面上
      for (const q of questions)
        lines.push(
          `**${q.label ?? q.number}**：在下面写，或直接写在卷面上。`,
          ""
        )
    }
    lines.push("")
  }
  return lines.join("\n")
}

const ROW = /^\|\s*(\d+)\s*\|([^|\n]*)\|([^|\n]*)\|([^|\n]*)\|[ \t]*$/gm

/**
 * 读出各题作答（大写字母）。
 * @param {string} md
 * @returns {Record<number, string>}
 */
export function readAnswers(md) {
  /** @type {Record<number, string>} */
  const answers = {}
  for (const [, number, mine] of md.matchAll(ROW)) {
    const value = mine.trim().toUpperCase()
    if (value) answers[Number(number)] = value
  }
  return answers
}

/** @param {string} md */
export function isSubmitted(md) {
  return /^状态：已交卷/m.test(md)
}

/**
 * 改一题的作答；空串表示清除。
 * @param {string} md
 * @param {number} number
 * @param {string} value
 */
export function setAnswer(md, number, value) {
  return md.replace(ROW, (line, n, _mine, key, result) =>
    Number(n) === number ? `| ${n} | ${value} |${key}|${result}|` : line
  )
}

/**
 * 判分：选择题对几道、错了哪些（没作答也算错）。
 * @param {any} paper
 * @param {Record<number, string>} answers
 */
export function grade(paper, answers) {
  const questions = choiceQuestions(paper)
  const wrong = questions.filter((q) => (answers[q.number] ?? "") !== q.answer)
  return {
    total: questions.length,
    correct: questions.length - wrong.length,
    wrong,
  }
}

/**
 * 交卷：填答案和对错、改状态行、在文末重写「错题解析」（附作文、翻译的参考答案）。
 * @param {string} md
 * @param {any} paper
 * @param {string} date `YYYY-MM-DD`
 */
export function submitSheet(md, paper, date) {
  const answers = readAnswers(md)
  const result = grade(paper, answers)
  const key = new Map(choiceQuestions(paper).map((q) => [q.number, q.answer]))
  let next = md.replace(ROW, (line, n, mine) => {
    const answer = key.get(Number(n))
    if (answer === undefined) return line
    const ok = mine.trim().toUpperCase() === answer
    return `| ${n} |${mine}| ${answer} | ${ok ? "✓" : "✗"} |`
  })
  next = next.replace(
    STATUS,
    `状态：已交卷（${date}，选择题 ${result.correct}/${result.total}）`
  )
  const cut = next.indexOf(`\n${EXPLAIN_HEADING}`)
  if (cut >= 0) next = next.slice(0, cut)
  const body = result.wrong.map(
    (q) =>
      `### 第 ${q.number} 题：你选 ${answers[q.number] ?? "（未作答）"}，答案 ${q.answer}\n\n${q.explanation || "（没有解析）"}\n`
  )
  const references = allQuestions(paper)
    .filter((q) => !q.options?.length && q.reference)
    .map((q) => `### ${q.label ?? q.number}参考\n\n${q.reference}\n`)
  return `${next.trimEnd()}\n\n${EXPLAIN_HEADING}\n\n${[...(body.length ? body : ["全对。\n"]), ...references].join("\n")}`
}
