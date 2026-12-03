// @ts-check
/// <reference path="../../berth-plugin.d.ts" />
// 页面经 scripts.run("ui/api.js", { action, … }) 调用的后端；Agent 也可以 `berth tools call exam ui/api.js`。
// 一套卷是项目里的一个文件夹 exam/<卷名>/：paper.pdf（原卷）、paper.json（题目与答案）、audio.mp3（听力，可选），
// 格式见 usage.md。答题卡 answers.md 由插件建在同一文件夹，卷面手写也写回 paper.pdf：全在项目里，Agent 直接读。
// 脚本里没有 files 命名空间，用 fs 读写「项目根/exam/…」。

import {
  buildSheet,
  choiceQuestions,
  isSubmitted,
  readAnswers,
  setAnswer,
  submitSheet,
} from "./sheet.js"

const ROOT = "exam"

/** @param {any} input */
export default async function (input) {
  switch (input?.action) {
    case "state":
      return await state()
    case "open":
      return await open(String(input.id))
    case "paper":
      return await paperView(String(input.id))
    case "answer":
      return await answer(
        String(input.id),
        Number(input.number),
        String(input.value ?? "")
      )
    case "submit":
      return await submit(String(input.id))
    case "audio":
      return await berth.fs.readBase64(
        `${await folder(String(input.id))}/audio.mp3`
      )
    default:
      throw new Error(`unknown action: ${input?.action}`)
  }
}

async function project() {
  const project = await berth.env.project()
  if (!project) throw new Error("先打开一个项目")
  return project
}

/** @param {string} id 卷名（文件夹名），会拼进路径 */
async function folder(id) {
  if (!id || id === "." || id === ".." || /[/\\]/.test(id))
    throw new Error(`bad paper: ${id}`)
  return `${(await project()).root}/${ROOT}/${id}`
}

/** @param {string} dir 不存在时为空 */
async function names(dir) {
  return (await berth.fs.stat(dir))?.kind === "dir"
    ? await berth.fs.list(dir)
    : []
}

/** @param {string} id */
async function loadPaper(id) {
  return JSON.parse(await berth.fs.readText(`${await folder(id)}/paper.json`))
}

async function state() {
  const project = await berth.env.project()
  if (!project) return { project: null, papers: [], current: null }
  const papers = []
  for (const name of await names(`${project.root}/${ROOT}`)) {
    const dir = `${project.root}/${ROOT}/${name}`
    const files = new Set(await names(dir))
    if (!files.has("paper.json") || !files.has("paper.pdf")) continue
    const status = files.has("answers.md")
      ? ((await berth.fs.readText(`${dir}/answers.md`)).match(
          /^状态：(.*)$/m
        )?.[1] ?? "")
      : ""
    papers.push({ id: name, status, hasAudio: files.has("audio.mp3") })
  }
  papers.sort((a, b) => b.id.localeCompare(a.id, "zh-CN", { numeric: true }))
  const current = (await berth.storage.get(`current:${project.id}`)) ?? null
  return {
    project,
    papers,
    current: papers.some((p) => p.id === current) ? current : null,
  }
}

/**
 * 开卷：没有答题卡就建一份，记为当前试卷。
 * @param {string} id
 */
async function open(id) {
  await readSheet(id, await loadPaper(id))
  await berth.storage.set(`current:${(await project()).id}`, id)
  return { pdf: `${ROOT}/${id}/paper.pdf` }
}

/**
 * 读答题卡；没有（第一次做，或用户删了重做）就新建一份。
 * @param {string} id
 * @param {any} paper
 */
async function readSheet(id, paper) {
  const path = `${await folder(id)}/answers.md`
  if (await berth.fs.stat(path)) return await berth.fs.readText(path)
  const md = buildSheet(paper)
  await berth.fs.writeText(path, md)
  return md
}

/**
 * 页面做题用的数据：题号与选项、听力分段与原文、当前作答；交卷后带答案。
 * @param {string} id
 */
async function paperView(id) {
  const paper = await loadPaper(id)
  const dir = await folder(id)
  const md = await readSheet(id, paper)
  const submitted = isSubmitted(md)
  const hasAudio = (await berth.fs.stat(`${dir}/audio.mp3`)) !== null
  return {
    id,
    title: paper.title ?? id,
    sections: paper.sections.map((/** @type {any} */ s) => ({
      title: s.title,
      groups: s.groups.map((/** @type {any} */ g) => ({
        title: g.title ?? null,
        audioSegment: g.audioSegment ?? null,
        questions: g.questions.map((/** @type {any} */ q) => ({
          number: q.number,
          label: q.label ?? null,
          options: q.options ?? [],
        })),
      })),
    })),
    audio: hasAudio ? { segments: paper.audio?.segments ?? [] } : null,
    answers: readAnswers(md),
    submitted,
    status: md.match(/^状态：(.*)$/m)?.[1] ?? "",
    key: submitted
      ? Object.fromEntries(
          choiceQuestions(paper).map((q) => [q.number, q.answer])
        )
      : null,
  }
}

/**
 * @param {string} id
 * @param {number} number
 * @param {string} value
 */
async function answer(id, number, value) {
  if (!/^[A-Z]?$/.test(value)) throw new Error(`bad answer: ${value}`)
  const path = `${await folder(id)}/answers.md`
  await berth.fs.writeText(
    path,
    setAnswer(await berth.fs.readText(path), number, value)
  )
  return { ok: true }
}

/** @param {string} id */
async function submit(id) {
  const path = `${await folder(id)}/answers.md`
  const now = new Date()
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((n) => String(n).padStart(2, "0"))
    .join("-")
  await berth.fs.writeText(
    path,
    submitSheet(await berth.fs.readText(path), await loadPaper(id), date)
  )
  return { ok: true }
}
