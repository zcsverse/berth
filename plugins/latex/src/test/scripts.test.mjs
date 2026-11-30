// node --test plugins/latex/src/test/scripts.test.mjs
import assert from "node:assert/strict"
import test from "node:test"

// 内存里的 berth.fs / storage，够 compile.js、notes.js 用（history.js 见 history.test.mjs）
const files = new Map()
const notFound = (path) =>
  Object.assign(new Error(`not found: ${path}`), { reason: "not-found" })
globalThis.berth = {
  storage: { dir: "/state" },
  env: { vars: { PWD: "/p", HOME: "/home/u" } },
  fs: {
    readText: async (path) => {
      if (!files.has(path)) throw notFound(path)
      return files.get(path)
    },
    writeText: async (path, text) => void files.set(path, text),
    remove: async (path) => void files.delete(path),
    list: async (dir) =>
      [...files.keys()]
        .filter((path) => path.startsWith(`${dir}/`))
        .map((path) => path.slice(dir.length + 1))
        .filter((name) => !name.includes("/")),
  },
}
const { parseLog, findMain, engineOf } =
  await import("../../private/compile.js")

const paper = "/p/paper/main.tex"

test("parseLog picks file:line errors with their source line, deduped", () => {
  const log = [
    "(./main.tex",
    "./chapters/intro.tex:12: Undefined control sequence.",
    "l.12 \\foo",
    "        bar",
    "./chapters/intro.tex:12: Undefined control sequence.",
    "l.12 \\foo",
    "! Emergency stop.",
    "LaTeX Warning: Reference `x' on page 1 undefined on input line 3.",
  ].join("\n")
  assert.deepEqual(parseLog(log), [
    {
      file: "chapters/intro.tex",
      line: 12,
      message: "Undefined control sequence.",
      source: "\\foo",
    },
    { file: null, line: null, message: "Emergency stop." },
  ])
})

test("findMain follows the magic comment, itself, then a sibling main file", async () => {
  files.clear()
  assert.equal(
    await findMain(
      "/p/paper/chapters/a.tex",
      "% !TEX root = ../main.tex\nhello"
    ),
    "/p/paper/main.tex"
  )
  assert.equal(await findMain(paper, "\\documentclass{article}"), paper)
  files.set("/p/paper/main.tex", "\\documentclass{ctexart}")
  files.set("/p/paper/chapters/b.tex", "\\section{B}")
  assert.equal(
    await findMain("/p/paper/chapters/b.tex", "\\section{B}"),
    "/p/paper/main.tex"
  )
  // 注释掉的 \documentclass 不算
  assert.equal(await findMain("/q/x.tex", "% \\documentclass{article}"), null)
})

test("engineOf honours % !TEX program and defaults to xelatex", () => {
  assert.equal(
    engineOf("% !TEX program = pdflatex\n\\documentclass{a}"),
    "pdflatex"
  )
  assert.equal(engineOf("\\documentclass{a}"), "xelatex")
})

const { add: addNote, insertEntry } = await import("../../private/notes.js")

test("notes go into AGENTS.md next to the main file and link CLAUDE.md", async () => {
  files.clear()
  files.set("/p/paper/main.tex", "\\documentclass{article}")
  files.set(
    "/p/paper/sections/intro.tex",
    "% !TEX root = ../main.tex\nWe propose a novel"
  )
  const first = await addNote({
    path: "/p/paper/sections/intro.tex",
    note: "不用 novel 这类自夸词",
    excerpt: "We propose a\n  novel",
    line: 2,
  })
  assert.deepEqual(first, { file: "/p/paper/AGENTS.md", created: true })
  await addNote({ path: "/p/paper/main.tex", note: "智能体统一写作 Agent" })
  const doc = files.get("/p/paper/AGENTS.md")
  assert.ok(
    doc.endsWith(
      "## 注意点\n\n- 不用 novel 这类自夸词\n  反例（sections/intro.tex:2）：We propose a novel\n- 智能体统一写作 Agent\n"
    ),
    doc
  )
  assert.equal(files.get("/p/paper/CLAUDE.md"), "@AGENTS.md\n")
  await assert.rejects(addNote({ path: "/p/paper/main.tex", note: " " }))
})

test("insertEntry keeps later sections and adds a missing section", () => {
  assert.equal(
    insertEntry("# x\n\n## 注意点\n\n- a\n\n## 其他\nb\n", "- c\n"),
    "# x\n\n## 注意点\n\n- a\n- c\n\n## 其他\nb\n"
  )
  assert.equal(
    insertEntry("# 自己写的", "- c\n"),
    "# 自己写的\n\n## 注意点\n\n- c\n"
  )
})

test("a file in an added paper compiles that paper's chosen main file, and notes go to the paper folder", async () => {
  files.clear()
  // 两个都含 \documentclass：不猜，用户添加论文时选了 paper.tex
  files.set("/p/thesis/main.tex", "\\documentclass{article}\n")
  files.set("/p/thesis/paper.tex", "\\documentclass{article}\n")
  files.set("/p/thesis/sec/a.tex", "intro\n")
  files.set(
    "/state/papers.json",
    JSON.stringify([{ root: "/p/thesis", main: "paper.tex" }])
  )
  assert.equal(
    await findMain("/p/thesis/sec/a.tex", "intro\n"),
    "/p/thesis/paper.tex"
  )
  assert.equal(
    await findMain("/p/thesis/main.tex", "\\documentclass{article}\n"),
    "/p/thesis/paper.tex"
  )
  const { add } = await import("../../private/notes.js")
  const { file } = await add({
    path: "/p/thesis/sec/a.tex",
    note: "用主动语态",
  })
  assert.equal(file, "/p/thesis/AGENTS.md")
})
