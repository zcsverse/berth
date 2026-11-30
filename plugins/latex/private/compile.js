// 编译 LaTeX：找主文件 → latexmk → 从日志挑出错误。
// 页面经 berth.scripts.run("private/compile.js", { path }) 调用；Agent 在终端里：
//   berth tools run latex private/compile.js <文件.tex>

import { paperOf } from "./papers.js"
import { absolute } from "./paths.js"

const TIMEOUT_MS = 180_000
const ENGINES = ["xelatex", "pdflatex", "lualatex"]

const dirname = (path) => path.replace(/\/[^/]*$/, "") || "/"

/** `a/b/../c` → `a/c`（魔法注释里的相对路径）。 */
function normalize(path) {
  const out = []
  for (const part of path.split("/")) {
    if (part === "..") out.pop()
    else if (part !== "." && (part || !out.length)) out.push(part)
  }
  return out.join("/") || "/"
}

/** 文件开头的 `% !TEX root = ../main.tex` / `% !TEX program = pdflatex`。 */
export function magic(content, key) {
  const pattern = new RegExp(
    `^\\s*%\\s*!\\s*TEX\\s+(?:TS-)?${key}\\s*=\\s*(.+?)\\s*$`,
    "im"
  )
  return pattern.exec(content.split("\n").slice(0, 20).join("\n"))?.[1] ?? null
}

const isMain = (content) => /^[^%\n]*\\documentclass/m.test(content)

async function readOrNull(path) {
  try {
    return await berth.fs.readText(path)
  } catch (error) {
    if (error.reason === "not-found") return null
    throw error
  }
}

/**
 * 主文件：文件在已添加的论文里就用那篇论文登记的主文件；否则魔法注释 > 自己含 \documentclass >
 * 同目录及上一级里唯一含 \documentclass 的 .tex。
 */
export async function findMain(path, content) {
  const paper = await paperOf(path)
  if (paper) return `${paper.root}/${paper.main}`
  const root = magic(content, "root")
  if (root)
    return normalize(root.startsWith("/") ? root : `${dirname(path)}/${root}`)
  if (isMain(content)) return path
  for (const dir of [dirname(path), dirname(dirname(path))]) {
    const names = (await berth.fs.list(dir).catch(() => [])).filter((name) =>
      name.endsWith(".tex")
    )
    const mains = []
    for (const name of names) {
      const text = await readOrNull(`${dir}/${name}`)
      if (text && isMain(text)) mains.push(`${dir}/${name}`)
    }
    if (mains.length === 1) return mains[0]
  }
  return null
}

/** 按 `% !TEX program` 魔法注释；缺省 xelatex（中文论文最稳）。 */
export function engineOf(content) {
  const declared = magic(content, "program")?.toLowerCase()
  return ENGINES.includes(declared) ? declared : "xelatex"
}

/**
 * 日志里的错误。`-file-line-error` 让错误行形如 `./chapters/intro.tex:12: Undefined control sequence.`，
 * 紧跟的 `l.12 …` 是出错的源码。宿主给的 `max_print_line` 够大，行不会被 TeX 折断。
 */
export function parseLog(log) {
  const errors = []
  const lines = log.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const match = /^(.+?\.(?:tex|sty|cls|bib|ltx|bbl)):(\d+): (.*)$/.exec(
      lines[i]
    )
    const bare = !match && lines[i].startsWith("! ") ? lines[i].slice(2) : null
    if (!match && !bare) continue
    const source = lines
      .slice(i + 1, i + 8)
      .find((line) => /^l\.\d+ /.test(line))
      ?.replace(/^l\.\d+ /, "")
    const error = match
      ? {
          file: match[1].replace(/^\.\//, ""),
          line: Number(match[2]),
          message: match[3].trim(),
        }
      : { file: null, line: null, message: bare.trim() }
    if (source) error.source = source.trim()
    const key = `${error.file}:${error.line}:${error.message}`
    if (!errors.some((e) => `${e.file}:${e.line}:${e.message}` === key))
      errors.push(error)
  }
  return errors
}

/** GUI 的 PATH 常不含 TeX（TinyTeX 装在家目录）：先 PATH，再常见安装位置。`name` 如 latexmk / latexdiff。 */
export async function findTex(name) {
  const found = await berth.process.which(name)
  if (found) return found
  const home = berth.env.vars.HOME ?? ""
  const candidates = [
    `${home}/bin/${name}`,
    `${home}/.TinyTeX/bin/x86_64-linux/${name}`,
    `${home}/.TinyTeX/bin/aarch64-linux/${name}`,
    `${home}/Library/TinyTeX/bin/universal-darwin/${name}`,
    `/Library/TeX/texbin/${name}`,
    `/usr/local/bin/${name}`,
    `/usr/bin/${name}`,
  ]
  for (const candidate of candidates)
    if ((await berth.fs.stat(candidate))?.kind === "file") return candidate
  return null
}

/**
 * `{ path }`（绝对路径）→ `{ ok, main, pdf, engine, errors, tail }`；读的是磁盘，
 * 页面负责先让宿主把编辑器内容写盘（QuickJS 没有定时器，没法在这里等）。
 */
export async function compile({ path }) {
  const text = await berth.fs.readText(path)
  const main = await findMain(path, text)
  if (!main) return { ok: false, reason: "no-main" }
  const latexmk = await findTex("latexmk")
  if (!latexmk) return { ok: false, reason: "no-latexmk" }

  const mainText = main === path ? text : await berth.fs.readText(main)
  const engine = engineOf(mainText)
  const name = main.slice(dirname(main).length + 1)
  const bin = dirname(latexmk)
  const result = await berth.process.exec(
    latexmk,
    [
      `-${engine === "pdflatex" ? "pdf" : engine === "lualatex" ? "lualatex" : "xelatex"}`,
      "-synctex=1",
      "-interaction=nonstopmode",
      "-file-line-error",
      "-halt-on-error",
      name,
    ],
    {
      cwd: dirname(main),
      timeoutMs: TIMEOUT_MS,
      env: {
        PATH: `${bin}:${berth.env.vars.PATH ?? "/usr/bin:/bin"}`,
        max_print_line: "10000",
      },
    }
  )
  const log =
    (await readOrNull(main.replace(/\.tex$/, ".log"))) ??
    `${result.stdout}\n${result.stderr}`
  const errors = parseLog(log)
  const pdf = main.replace(/\.tex$/, ".pdf")
  return {
    ok: result.code === 0 && errors.length === 0,
    timedOut: result.code === null,
    main,
    pdf: (await berth.fs.stat(pdf)) ? pdf : null,
    engine,
    errors,
    tail: result.code === 0 ? "" : log.split("\n").slice(-30).join("\n"),
  }
}

export default async function run(input) {
  if (!Array.isArray(input)) return compile(input ?? {})
  const [file] = input
  if (!file) {
    console.error("usage: berth tools run latex private/compile.js <file.tex>")
    return 2
  }
  const result = await compile({ path: absolute(file) })
  if (result.reason) {
    console.error(`compile failed: ${result.reason}`)
    return 1
  }
  for (const e of result.errors)
    console.log(`${e.file ?? result.main}:${e.line ?? "?"}: ${e.message}`)
  console.log(
    result.ok ? `ok: ${result.pdf}` : `failed (${result.errors.length} errors)`
  )
  if (!result.ok && !result.errors.length) console.log(result.tail)
  return result.ok ? 0 : 1
}
