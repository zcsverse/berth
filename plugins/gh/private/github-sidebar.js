// @ts-check
/// <reference path="../../berth-plugin.d.ts" />
// GitHub 侧栏工作台后端脚本：
// - current: 检测当前项目的 GitHub 仓库并拉取 Open PR / Open Issues / Actions CI 状态
// - myRepos: 当前登录用户的仓库列表（带缓存）
// - stars:   当前登录用户的星标仓库（复用 STARS_KEY 缓存，与 star.js 联动）
// - trending: GitHub 趋势（GitHubTrendingRSS + GraphQL 补全，带缓存）
// - search:  GitHub 全站仓库搜索（优先 gh api，未登录回退公开 API）

import {
  gh,
  RANGES,
  repoName,
  STARS_KEY,
  trendingKey,
} from "../views/common.js"

const API_BASE = "https://api.github.com"
const FEED = "https://mshibanami.github.io/GitHubTrendingRSS/{range}/all.xml"
const HOUR = 3600 * 1000
const MY_REPOS_KEY = "my-repos"
const MY_REPOS_TTL_MS = 10 * 60 * 1000
const TRENDING_TTL_MS = {
  daily: 4 * HOUR,
  weekly: 12 * HOUR,
  monthly: 24 * HOUR,
}
const LIMIT = 25

/**
 * 解析常见 GitHub remote URL（HTTPS / SSH / ssh://）为 `owner/repo`。
 * @param {string} raw
 * @returns {string | null}
 */
export function parseGithubRemote(raw) {
  const trimmed = String(raw ?? "").trim()
  if (!trimmed) return null
  const match = /(?:github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(
    trimmed
  )
  if (!match) return null
  try {
    return repoName(match[1])
  } catch {
    return null
  }
}

/** 调 GitHub API 返回 JSON；优先 gh（享登录态配额与私有仓库），失败回退公开 API。 */
async function apiJson(/** @type {string} */ endpoint) {
  try {
    return JSON.parse(await gh(["api", endpoint]))
  } catch {
    const res = await berth.http.fetch(`${API_BASE}/${endpoint}`, {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": "Berth-GH-Plugin",
      },
      timeoutMs: 20_000,
    })
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`GitHub API ${endpoint}: HTTP ${res.status}`)
    }
    return JSON.parse(res.text)
  }
}

/** 检测当前项目对应的 GitHub `owner/repo` 与当前分支。 */
async function detectCurrentRepo() {
  const project = await berth.env.project()
  if (!project?.root) return { project: null, repo: null, branch: null }

  const [remoteRes, branchRes] = await Promise.all([
    berth.process
      .exec("git", ["remote", "get-url", "origin"], {
        cwd: project.root,
        timeoutMs: 5_000,
      })
      .catch(() => ({ code: 1, stdout: "", stderr: "" })),
    berth.process
      .exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: project.root,
        timeoutMs: 5_000,
      })
      .catch(() => ({ code: 1, stdout: "", stderr: "" })),
  ])

  let repo = remoteRes.code === 0 ? parseGithubRemote(remoteRes.stdout) : null
  // 若自定义了 SSH Host 别名（如 github-work），回退用 gh repo view 解析
  if (!repo) {
    const ghView = await berth.process
      .exec(
        "gh",
        ["repo", "view", "--json", "nameWithOwner", "-q", ".nameWithOwner"],
        {
          cwd: project.root,
          timeoutMs: 8_000,
        }
      )
      .catch(() => ({ code: 1, stdout: "", stderr: "" }))
    if (ghView.code === 0) {
      try {
        repo = repoName(ghView.stdout.trim())
      } catch {
        repo = null
      }
    }
  }
  const branch = branchRes.code === 0 ? branchRes.stdout.trim() || null : null
  return { project, repo, branch }
}

/** 当前项目 GitHub 上下文：仓库概况 + Open PRs + Open Issues + 最近 Actions 运行。 */
async function currentContext() {
  const detected = await detectCurrentRepo()
  if (!detected.project) {
    return { hasProject: false, repo: null, branch: null }
  }
  if (!detected.repo) {
    return {
      hasProject: true,
      projectName: detected.project.name,
      repo: null,
      branch: detected.branch,
    }
  }

  const fullName = detected.repo
  const [info, issuesRaw, runsRaw] = await Promise.all([
    apiJson(`repos/${fullName}`).catch(() => null),
    apiJson(
      `repos/${fullName}/issues?state=open&per_page=20&sort=updated&direction=desc`
    ).catch(() => []),
    apiJson(`repos/${fullName}/actions/runs?per_page=8`).catch(() => ({
      workflow_runs: [],
    })),
  ])

  const allItems = Array.isArray(issuesRaw) ? issuesRaw : []
  /** @param {any} item */
  const mapItem = (item) => ({
    number: Number(item.number),
    title: String(item.title || ""),
    url: String(item.html_url || ""),
    author: String(item.user?.login || ""),
    comments: Number(item.comments || 0),
    updatedAt: String(item.updated_at || ""),
    draft: Boolean(item.draft),
    labels: Array.isArray(item.labels)
      ? item.labels.slice(0, 3).map((/** @type {any} */ l) => ({
          name: String(l.name || ""),
          color: String(l.color || ""),
        }))
      : [],
  })

  const pulls = allItems
    .filter((item) => Boolean(item.pull_request))
    .map(mapItem)
  const issues = allItems.filter((item) => !item.pull_request).map(mapItem)
  const runs = Array.isArray(runsRaw?.workflow_runs)
    ? runsRaw.workflow_runs.slice(0, 8).map((/** @type {any} */ run) => ({
        id: Number(run.id),
        name: String(run.name || run.display_title || "Workflow"),
        title: String(run.display_title || run.name || ""),
        branch: String(run.head_branch || ""),
        status: String(run.status || ""),
        conclusion: run.conclusion ? String(run.conclusion) : null,
        url: String(run.html_url || ""),
        updatedAt: String(run.updated_at || run.created_at || ""),
      }))
    : []

  return {
    hasProject: true,
    projectName: detected.project.name,
    branch: detected.branch,
    repo: {
      full_name: fullName,
      description: info?.description ? String(info.description) : null,
      stars: info ? Number(info.stargazers_count || 0) : null,
      forks: info ? Number(info.forks_count || 0) : null,
      openIssues: info ? Number(info.open_issues_count || 0) : null,
      defaultBranch: info?.default_branch ? String(info.default_branch) : null,
      isPrivate: Boolean(info?.private),
      url: info?.html_url
        ? String(info.html_url)
        : `https://github.com/${fullName}`,
    },
    pulls,
    issues,
    runs,
  }
}

/** 个人仓库列表（需 gh 登录）。 */
async function myRepos(/** @type {boolean} */ refresh) {
  /** @type {{ at: number, repos: any[] } | undefined} */
  const cached = refresh ? undefined : await berth.storage.get(MY_REPOS_KEY)
  if (cached?.repos && Date.now() - cached.at < MY_REPOS_TTL_MS) {
    return cached
  }
  const out = await gh([
    "api",
    "user/repos?sort=pushed&per_page=100&affiliation=owner,collaborator,organization_member",
    "--jq",
    ".[] | {full_name, description, stars: .stargazers_count, forks: .forks_count, language, private, pushed_at}",
  ])
  const repos = out
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const item = JSON.parse(line)
      return { ...item, starred: null }
    })
  const fresh = { at: Date.now(), repos }
  await berth.storage.set(MY_REPOS_KEY, fresh)
  return fresh
}

/** 自己的星标仓库列表（复用 STARS_KEY）。 */
async function starred(/** @type {boolean} */ refresh) {
  const cached = refresh ? undefined : await berth.storage.get(STARS_KEY)
  if (Array.isArray(cached)) return { repos: cached }
  const out = await gh([
    "api",
    "user/starred?per_page=100",
    "--paginate",
    "--jq",
    ".[] | {full_name, description, stars: .stargazers_count, forks: .forks_count, language}",
  ])
  const repos = out
    .split("\n")
    .filter(Boolean)
    .map((line) => ({ ...JSON.parse(line), starred: true }))
  await berth.storage.set(STARS_KEY, repos)
  return { repos }
}

/** GitHub 趋势。 */
async function trending(
  /** @type {"daily" | "weekly" | "monthly"} */ range,
  /** @type {boolean} */ refresh
) {
  const key = trendingKey(range)
  /** @type {{ at: number, repos: any[] } | undefined} */
  const cached = await berth.storage.get(key)
  if (!refresh && cached && Date.now() - cached.at < TRENDING_TTL_MS[range]) {
    return cached
  }
  const response = await berth.http.fetch(FEED.replace("{range}", range))
  if (response.status !== 200) {
    throw new Error(`GitHub trending feed: HTTP ${response.status}`)
  }
  const fresh = {
    at: Date.now(),
    repos: await enrich(parseFeed(response.text)),
  }
  await berth.storage.set(key, fresh)
  return fresh
}

/** 全站搜索 GitHub 仓库。 */
async function searchRepos(/** @type {string} */ query) {
  const q = String(query ?? "").trim()
  if (!q) return { total: 0, repos: [] }
  const data = await apiJson(
    `search/repositories?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=25`
  )
  const items = Array.isArray(data?.items) ? data.items : []
  const starredSet = new Set(
    ((await berth.storage.get(STARS_KEY)) ?? []).map(
      (/** @type {any} */ r) => r.full_name
    )
  )
  const repos = items.map((/** @type {any} */ item) => ({
    full_name: String(item.full_name || ""),
    description: item.description ? String(item.description) : null,
    stars: Number(item.stargazers_count || 0),
    forks: Number(item.forks_count || 0),
    language: item.language ? String(item.language) : null,
    private: Boolean(item.private),
    starred: starredSet.has(item.full_name) ? true : false,
  }))
  return { total: Number(data?.total_count || repos.length), repos }
}

function parseFeed(/** @type {string} */ xml) {
  const repos = []
  for (const [, item] of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const title = /<title>([\s\S]*?)<\/title>/.exec(item)?.[1]?.trim() ?? ""
    if (!/^[\w.-]+\/[\w.-]+$/.test(title)) continue
    const html = unescape(
      /<description>([\s\S]*?)<\/description>/.exec(item)?.[1] ?? ""
    )
    const first = /<p>([\s\S]*?)<\/p>/.exec(html)?.[1] ?? ""
    const text = unescape(first.replace(/<[^>]*>/g, " "))
      .replace(/\s+/g, " ")
      .trim()
    repos.push({ full_name: title, description: text || null })
    if (repos.length >= LIMIT) break
  }
  return repos
}

function unescape(/** @type {string} */ text) {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
}

/** @param {{ full_name: string, description: string | null }[]} repos */
async function enrich(repos) {
  if (!repos.length) return []
  const fields = repos
    .map((repo, i) => {
      const [owner, name] = repo.full_name.split("/")
      return `r${i}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { stargazerCount forkCount primaryLanguage { name } viewerHasStarred }`
    })
    .join("\n")
  /** @type {Record<string, any>} */
  let data = {}
  try {
    data =
      JSON.parse(await gh(["api", "graphql", "-f", `query={ ${fields} }`]))
        .data ?? {}
  } catch {
    // 未登录 gh 或限流时降级为不带数字的列表
  }
  return repos.map((repo, i) => {
    const info = data[`r${i}`]
    return {
      ...repo,
      stars: info?.stargazerCount ?? null,
      forks: info?.forkCount ?? null,
      language: info?.primaryLanguage?.name ?? null,
      starred: info ? Boolean(info.viewerHasStarred) : null,
    }
  })
}

/** @param {any} input */
export default async function (input) {
  const action = String(input?.action ?? "current")
  switch (action) {
    case "current":
      return await currentContext()
    case "myRepos":
      return await myRepos(Boolean(input?.refresh))
    case "stars":
      return await starred(Boolean(input?.refresh))
    case "trending": {
      const range = RANGES.find((id) => id === input?.range) ?? "daily"
      return await trending(range, Boolean(input?.refresh))
    }
    case "search":
      return await searchRepos(String(input?.query ?? ""))
    default:
      throw new Error(`unknown action: ${action}`)
  }
}
