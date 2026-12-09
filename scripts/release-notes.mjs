#!/usr/bin/env node
// 生成公开仓库快照 commit message（同时也是 GitHub Release 与自动更新的正文）：
// 仅保留面向用户的 feat / fix，最多展示 8 条（feat 优先），超出部分折叠为汇总行。
// 支持通过环境变量 RELEASE_NOTES_FILE 指定手工撰写的发布说明覆盖自动生成内容。
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import process from "node:process"

const MAX_ITEMS = 8
const IGNORED_SCOPES = new Set(["ci", "ts", "build", "test", "release", "deps"])
const COMMIT_RE = /^(feat|fix)(?:\(([^)]+)\))?!?:\s*(.+)$/i

function git(repo, args) {
  return execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim()
}

function tryGit(repo, args) {
  try {
    return git(repo, args)
  } catch {
    return ""
  }
}

const ref = process.argv[2] || "main"
const repo = git(process.cwd(), ["rev-parse", "--show-toplevel"])
const pkgJson = JSON.parse(git(repo, ["show", `${ref}:package.json`]))
const version = pkgJson.version

const title = `Berth ${version}`
const customFile = process.env.RELEASE_NOTES_FILE?.trim()
if (customFile) {
  const body = readFileSync(customFile, "utf8").trim()
  process.stdout.write(body ? `${title}\n\n${body}\n` : `${title}\n`)
  process.exit(0)
}

// 找上一个「不同版本号」的发版提交：即使当前版本因 CI 失败重跑过，区间仍稳定从上一正式版算起。
const releaseHistory = tryGit(repo, [
  "log",
  "-n",
  "20",
  "--format=%H\t%s",
  "--grep=^chore(release): 发布 ",
  ref,
])

let prevRelease = ""
const currentReleaseSubject = `chore(release): 发布 ${version}`
for (const entry of releaseHistory.split("\n")) {
  const [sha, ...rest] = entry.split("\t")
  if (!sha) continue
  const subject = rest.join("\t").trim()
  if (subject === currentReleaseSubject) continue
  prevRelease = sha
  break
}

const range = prevRelease ? `${prevRelease}..${ref}` : `${ref}~20..${ref}`
const rawSubjects = tryGit(repo, ["log", "--no-merges", "--format=%s", range])

const feats = []
const fixes = []
const seen = new Set()

for (const line of rawSubjects.split("\n")) {
  const trimmed = line.trim()
  if (!trimmed) continue
  const match = COMMIT_RE.exec(trimmed)
  if (!match) continue

  const type = match[1].toLowerCase()
  const scope = match[2]?.trim() || ""
  const subject = match[3].trim()
  if (!subject) continue

  if (
    scope &&
    scope
      .split(/[,/]+/)
      .map((s) => s.trim().toLowerCase())
      .every((s) => IGNORED_SCOPES.has(s))
  ) {
    continue
  }

  const dedupeKey = `${type}:${scope.toLowerCase()}:${subject.toLowerCase()}`
  if (seen.has(dedupeKey)) continue
  seen.add(dedupeKey)

  const formatted = scope ? `- **${scope}**: ${subject}` : `- ${subject}`
  if (type === "feat") feats.push(formatted)
  else fixes.push(formatted)
}

// feat 优先，总数封顶 MAX_ITEMS
const shownFeats = feats.slice(0, MAX_ITEMS)
const remainingSlots = Math.max(0, MAX_ITEMS - shownFeats.length)
const shownFixes = fixes.slice(0, remainingSlots)
const overflow =
  feats.length - shownFeats.length + (fixes.length - shownFixes.length)

const sections = []
if (shownFeats.length > 0) {
  sections.push(`### Features\n${shownFeats.join("\n")}`)
}
if (shownFixes.length > 0) {
  sections.push(`### Fixes\n${shownFixes.join("\n")}`)
}
if (overflow > 0) {
  sections.push(`- ... and ${overflow} more improvements & fixes`)
}

if (sections.length === 0) {
  process.stdout.write(`${title}\n`)
} else {
  process.stdout.write(`${title}\n\n${sections.join("\n\n")}\n`)
}
