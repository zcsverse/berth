// node --test plugins/latex/src/test/history.test.mjs
// 论文历史用真 git：临时目录里放一篇论文，berth.fs / process 接到 node 上。
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test from "node:test"

const base = await mkdtemp(join(tmpdir(), "latex-history-"))
const notFound = (path) =>
  Object.assign(new Error(`not found: ${path}`), { reason: "not-found" })
globalThis.berth = {
  storage: { dir: join(base, "state") },
  env: { vars: { PWD: base, HOME: "/nonexistent-home" } },
  fs: {
    readText: (path) =>
      readFile(path, "utf8").catch((error) => {
        throw error.code === "ENOENT" ? notFound(path) : error
      }),
    writeText: async (path, text) => {
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, text)
    },
    remove: (path) => rm(path, { recursive: true, force: true }),
    mkdir: (path) => mkdir(path, { recursive: true }).then(() => {}),
    stat: async (path) => {
      const info = await stat(path).catch(() => null)
      return (
        info && {
          kind: info.isDirectory() ? "dir" : "file",
          size: info.size,
          mtimeMs: info.mtimeMs,
        }
      )
    },
    list: async (dir) => {
      const { readdir } = await import("node:fs/promises")
      return readdir(dir)
    },
  },
  process: {
    exec: (cmd, args, options = {}) =>
      new Promise((resolve) => {
        const child = execFile(
          cmd,
          args,
          { cwd: options.cwd, encoding: "utf8" },
          (error, stdout, stderr) =>
            resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr })
        )
        if (options.stdin != null) child.stdin.end(options.stdin)
        else child.stdin.end()
      }),
  },
}
const { default: history } = await import("../../private/history.js")
const { default: papers } = await import("../../private/papers.js")

// snapshot 只回 { recorded, pending?, reverted? }；测试顺带取当前版本列表
async function snap(input) {
  const result = await history({ action: "snapshot", ...input })
  if (result.paper === null) return result
  const path = input.root ?? input.path
  const { versions } = await history({ action: "list", path })
  return { ...result, versions }
}

let n = 0
async function newPaper() {
  const root = join(base, `paper${++n}`)
  await berth.fs.writeText(
    join(root, "main.tex"),
    "\\documentclass{article}\n\\input{sections/intro}\n"
  )
  await berth.fs.writeText(join(root, "sections/intro.tex"), "intro v1\n")
  await berth.fs.writeText(join(root, "ref.bib"), "@a{x}\n")
  await berth.fs.writeText(join(root, "main.aux"), "build output\n")
  await berth.fs.writeText(join(root, "main.pdf"), "pdf\n")
  // 用户在侧栏添加这篇论文
  await papers({ action: "add", root, main: "main.tex" })
  return root
}

test.after(() => rm(base, { recursive: true, force: true }))

test("a section file records the whole paper folder, without build output", async () => {
  const root = await newPaper()
  const intro = join(root, "sections/intro.tex")
  let { versions } = await snap({ path: intro, by: "open" })
  assert.equal(versions.length, 1)
  assert.deepEqual(versions[0].files.map((f) => f.path).sort(), [
    "main.tex",
    "ref.bib",
    "sections/intro.tex",
  ])
  // 没改就不记
  ;({ versions } = await snap({ path: intro, by: "scan" }))
  assert.equal(versions.length, 1)
  // 别的文件（不在编辑器里）变了，扫描时记下
  await berth.fs.writeText(join(root, "ref.bib"), "@a{x}\n@b{y}\n")
  await berth.fs.writeText(join(root, "fig.png"), "\u0000png")
  ;({ versions } = await snap({ path: intro, by: "scan" }))
  assert.equal(versions.length, 2)
  assert.deepEqual(
    versions[0].files.map((f) => [f.path, f.added, f.binary]),
    [
      ["fig.png", 0, true],
      ["ref.bib", 1, false],
    ]
  )
  assert.equal(versions[0].n, 2)
})

test("editor content wins over disk, and a label names the latest version", async () => {
  const root = await newPaper()
  const intro = join(root, "sections/intro.tex")
  await snap({ path: intro, by: "open" })
  await snap({ path: intro, by: "edit", content: "intro unsaved\n" })
  const { versions } = await snap({
    path: intro,
    by: "manual",
    content: "intro unsaved\n",
    label: "投稿版",
  })
  // 磁盘还是 v1，但编辑器内容已记；手动存档没有新变动，名字挂到最新一版
  assert.deepEqual(
    versions.map((v) => [v.n, v.by, v.label, v.file]),
    [
      [2, "edit", "投稿版", "sections/intro.tex"],
      [1, "open", undefined, "sections/intro.tex"],
    ]
  )
  const { content } = await history({
    action: "get",
    path: intro,
    id: versions[0].id,
  })
  assert.equal(content, "intro unsaved\n")
})

test("restore one file, or the whole paper (deleting files added later)", async () => {
  const root = await newPaper()
  const main = join(root, "main.tex")
  const intro = join(root, "sections/intro.tex")
  const first = (await snap({ path: main, by: "open" })).versions[0]
  await berth.fs.writeText(intro, "intro v2\n")
  await berth.fs.writeText(join(root, "new.sty"), "% new\n")
  await snap({ path: main, by: "scan" })

  const one = await history({
    action: "restore",
    path: intro,
    id: first.id,
    content: "intro v2 edited\n",
  })
  assert.equal(one.content, "intro v1\n")
  assert.deepEqual(
    one.versions.slice(0, 2).map((v) => [v.by, v.from, v.file]),
    [
      ["restore", 1, "sections/intro.tex"],
      ["before", undefined, "sections/intro.tex"],
    ]
  )

  const all = await history({
    action: "restore",
    path: main,
    id: first.id,
    all: true,
  })
  assert.equal(all.versions[0].by, "restore")
  assert.equal(await readFile(intro, "utf8"), "intro v1\n")
  assert.equal(await stat(join(root, "new.sty")).catch(() => null), null)
  // 回退后编辑器补记的旧内容不再记回去
  const after = await snap({
    path: intro,
    by: "edit",
    content: "intro v2\n",
    unsaved: true,
  })
  assert.equal(after.versions.length, all.versions.length)
})

test("sessions group versions by writing time, and a version exports as the paper zip", async () => {
  const root = await newPaper()
  const main = join(root, "main.tex")
  // 第一段在一小时前（git 提交时间取环境变量）
  process.env.GIT_COMMITTER_DATE = `${Math.floor(Date.now() / 1000) - 3600} +0000`
  await snap({ path: main, by: "open" })
  delete process.env.GIT_COMMITTER_DATE
  await berth.fs.writeText(join(root, "sections/intro.tex"), "intro v2\n")
  await snap({ path: main, by: "scan" })
  await berth.fs.writeText(join(root, "sections/intro.tex"), "intro v3\n")
  await snap({ path: main, by: "scan", label: "投稿版" })

  const { versions, sessions } = await history({ action: "list", path: main })
  assert.equal(versions.length, 3)
  assert.deepEqual(
    sessions.map((s) => [s.n, s.count, s.from, s.to, s.labels]),
    [
      [3, 2, versions[2].id, versions[0].id, [{ n: 3, label: "投稿版" }]],
      [1, 1, null, versions[2].id, []],
    ]
  )
  // 这一段整篇的改动：intro 改了两次，合起来只算一处
  assert.deepEqual(
    sessions[0].files.map((f) => [f.path, f.added, f.removed]),
    [["sections/intro.tex", 1, 1]]
  )
  // 任选两版对比，to 缺省为最新
  const diff = await history({
    action: "changes",
    path: main,
    from: versions[2].id,
  })
  assert.deepEqual(
    diff.files.map((f) => f.path),
    ["sections/intro.tex"]
  )
  assert.equal(
    (await history({ action: "get", path: main, id: null })).content,
    ""
  )

  // 没有 ~/Downloads 时放论文目录旁边；包里是那一版的论文，不含编译产物
  const { path } = await history({
    action: "export",
    path: main,
    id: versions[0].id,
  })
  assert.equal(path, join(base, `${root.split("/").pop()}-v3-投稿版.zip`))
  const { stdout } = await berth.process.exec("python3", [
    "-c",
    "import sys,zipfile;print('\\n'.join(sorted(zipfile.ZipFile(sys.argv[1]).namelist())))",
    path,
  ])
  const name = root.split("/").pop()
  assert.deepEqual(
    stdout
      .trim()
      .split("\n")
      .filter((f) => !f.endsWith("/")),
    [`${name}/main.tex`, `${name}/ref.bib`, `${name}/sections/intro.tex`]
  )
})

test("passage history lists every version that touched the selected lines", async () => {
  const root = await newPaper()
  const intro = join(root, "sections/intro.tex")
  await berth.fs.writeText(intro, "title\nWe propose a novel method.\nend\n")
  await snap({ path: intro, by: "open" })
  await berth.fs.writeText(intro, "title\nWe propose a method.\nend\n")
  await snap({ path: intro, by: "scan", label: "删自夸词" })
  await berth.fs.writeText(
    intro,
    "new first line\ntitle\nWe propose a method.\nend\n"
  )
  await snap({ path: intro, by: "scan" })

  // 编辑器里又改回了旧说法：先记上，再看第 3 行这段的来历（行下移了也跟得上）
  const { versions } = await history({
    action: "passage",
    path: intro,
    start: 3,
    end: 3,
    content: "new first line\ntitle\nWe propose a novel method.\nend\n",
  })
  assert.deepEqual(
    versions.map((v) => [
      v.n,
      v.by,
      v.label,
      v.lines.map((l) => l.type + l.text),
    ]),
    [
      [
        4,
        "edit",
        undefined,
        ["-We propose a method.", "+We propose a novel method."],
      ],
      [
        2,
        "scan",
        "删自夸词",
        ["-We propose a novel method.", "+We propose a method."],
      ],
      [1, "open", undefined, ["+We propose a novel method."]],
    ]
  )
})

test("a new version that brings back a sentence deleted earlier is reported", async () => {
  const root = await newPaper()
  const intro = join(root, "sections/intro.tex")
  await berth.fs.writeText(intro, "We propose a novel method.\nshort\n")
  await snap({ path: intro, by: "open" })
  await berth.fs.writeText(intro, "We propose a method.\nshort\n")
  let result = await snap({ path: intro, by: "scan", label: "删自夸词" })
  assert.deepEqual(result.reverted, [])
  // Agent 改回旧说法：报出来，带上删掉它的那版
  result = await snap({
    path: intro,
    by: "external",
    content: "We propose a novel method.\nshort\n",
  })
  assert.deepEqual(result.reverted, [
    {
      text: "We propose a novel method.",
      file: "sections/intro.tex",
      n: 2,
      label: "删自夸词",
    },
  ])
  // 没新记版本（磁盘与已记的一致）就不报
  await berth.fs.writeText(intro, "We propose a novel method.\nshort\n")
  result = await snap({ path: intro, by: "scan" })
  assert.equal(result.reverted, undefined)
})

test("only folders the user added are papers; files elsewhere are not recorded", async () => {
  const loose = join(base, "notes")
  await berth.fs.writeText(
    join(loose, "draft.tex"),
    "\\documentclass{article}\n"
  )
  // 含 \documentclass 也不算论文：没添加就不记
  assert.deepEqual(await snap({ path: join(loose, "draft.tex"), by: "open" }), {
    paper: null,
  })
  await assert.rejects(
    history({ action: "list", path: join(loose, "draft.tex") }),
    /add the paper folder/
  )
  assert.equal(
    await berth.fs.stat(
      join(base, "state/papers", `${encodeURIComponent(loose)}.git`)
    ),
    null
  )

  // 添加后就记；移除后列表里没有了，但再加回来历史还在
  await assert.rejects(
    papers({ action: "add", root: loose, main: "missing.tex" }),
    /not found/
  )
  await papers({ action: "add", root: loose, main: "draft.tex" })
  const { versions } = await snap({
    path: join(loose, "draft.tex"),
    by: "open",
  })
  assert.equal(versions.length, 1)
  assert.deepEqual(await papers({ action: "browse", dir: loose }), {
    folders: [],
    tex: ["draft.tex"],
  })
  await papers({ action: "remove", root: loose })
  assert.equal(
    (await papers({ action: "list", under: loose })).papers.length,
    0
  )
  await papers({ action: "add", root: loose, main: "draft.tex" })
  assert.equal(
    (await history({ action: "list", root: loose })).versions.length,
    1
  )
})

test("any version can be named afterwards without changing the versions", async () => {
  const root = await newPaper()
  const main = join(root, "main.tex")
  await snap({ path: main, by: "open" })
  await berth.fs.writeText(join(root, "ref.bib"), "@b{y}\n")
  const { versions } = await snap({ path: main, by: "scan" })
  const ids = versions.map((v) => v.id)
  // 给较早那版起名、改名，再去掉；版本本身不变
  let result = await history({
    action: "label",
    root,
    id: ids[1],
    label: "导师改前",
  })
  assert.deepEqual(
    result.versions.map((v) => [v.id, v.label]),
    [
      [ids[0], undefined],
      [ids[1], "导师改前"],
    ]
  )
  result = await history({ action: "label", root, id: ids[1], label: "投稿版" })
  assert.equal(result.versions[1].label, "投稿版")
  const { path } = await history({ action: "export", root, id: ids[1] })
  assert.ok(path.endsWith("-v1-投稿版.zip"), path)
  result = await history({ action: "label", root, id: ids[1], label: "" })
  assert.equal(result.versions[1].label, undefined)
})

// 跑命令行，收集输出
async function cli(...args) {
  const lines = []
  const log = console.log
  console.log = (...parts) => lines.push(parts.join(" "))
  try {
    const code = await history(args)
    return { code, out: lines.join("\n") }
  } finally {
    console.log = log
  }
}

test("an agent leaves a note on its round; recent shows notes, files and the text changes", async () => {
  const root = await newPaper()
  const main = join(root, "main.tex")
  // 上一段在一小时前
  process.env.GIT_COMMITTER_DATE = `${Math.floor(Date.now() / 1000) - 3600} +0000`
  await snap({ path: main, by: "open" })
  delete process.env.GIT_COMMITTER_DATE
  // Agent 一轮改了两个文件，然后写一句说明：两处改动记成一版，说明挂在上面
  await berth.fs.writeText(
    join(root, "sections/intro.tex"),
    "intro rewritten\n"
  )
  await berth.fs.writeText(join(root, "ref.bib"), "@a{x}\n@c{z}\n")
  assert.equal((await cli("note", root, "改写引言，补一条参考文献")).code, 0)
  let { versions, sessions } = await history({ action: "list", root })
  assert.equal(versions.length, 2)
  assert.deepEqual(
    [versions[0].by, versions[0].note, versions[0].files.length],
    ["agent", "改写引言，补一条参考文献", 2]
  )
  assert.deepEqual(sessions[0].notes, [
    { n: 2, note: "改写引言，补一条参考文献" },
  ])
  // 没有新改动时再写说明：追加到最新一版
  await cli("note", root, "顺手检查了编译")
  ;({ versions } = await history({ action: "list", root }))
  assert.equal(versions.length, 2)
  assert.equal(versions[0].note, "改写引言，补一条参考文献；顺手检查了编译")

  const { code, out } = await cli(
    "recent",
    join(root, "sections/intro.tex"),
    "1"
  )
  assert.equal(code, 0)
  assert.match(out, /note #2: 改写引言，补一条参考文献；顺手检查了编译/)
  assert.match(out, /files: ref\.bib \+1 -0, sections\/intro\.tex \+1 -1/)
  assert.match(out, /-intro v1\n\+intro rewritten/)
})

test("a scan waits until files stop changing, so a burst of edits becomes one version", async () => {
  const root = await newPaper()
  const main = join(root, "main.tex")
  await snap({ path: main, by: "open" })
  await berth.fs.writeText(join(root, "sections/intro.tex"), "intro v2\n")
  // 刚改过：先不记
  let result = await snap({ path: main, by: "scan", settleMs: 60_000 })
  assert.equal(result.pending, true)
  assert.equal(result.versions.length, 1)
  await berth.fs.writeText(join(root, "ref.bib"), "@a{x}\n@d{w}\n")
  // 停下来一分钟后（把文件时间往前拨）：两处改动记成一版
  const old = new Date(Date.now() - 120_000)
  const { utimes } = await import("node:fs/promises")
  for (const file of ["sections/intro.tex", "ref.bib"])
    await utimes(join(root, file), old, old)
  result = await snap({ path: main, by: "scan", settleMs: 60_000 })
  assert.equal(result.pending, undefined)
  assert.equal(result.versions.length, 2)
  assert.equal(result.versions[0].files.length, 2)
})

test("after the main file changes, its PDF is not recorded; snapshot says whether it recorded", async () => {
  const root = await newPaper()
  const main = join(root, "main.tex")
  assert.equal(
    (await history({ action: "snapshot", path: main, by: "open" })).recorded,
    true
  )
  assert.equal(
    (await history({ action: "snapshot", path: main, by: "scan" })).recorded,
    false
  )
  await berth.fs.writeText(join(root, "thesis.tex"), "\\documentclass{book}\n")
  await papers({ action: "setMain", root, main: "thesis.tex" })
  await berth.fs.writeText(join(root, "thesis.pdf"), "pdf\n")
  await history({ action: "snapshot", path: main, by: "compile" })
  const { versions } = await history({ action: "list", root })
  assert.deepEqual(
    versions[0].files.map((f) => f.path),
    ["thesis.tex"]
  )
})
